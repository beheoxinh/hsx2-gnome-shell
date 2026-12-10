/**
 * Frame probe: pure helpers shared by the recorder, the controller and prefs.
 *
 * Nothing here touches the shell, GTK or GLib, so tests run under plain gjs.
 * The per-frame path uses Histogram.add and TopN.claim only: neither
 * allocates.
 */

export const LIMITS = Object.freeze({
    minSeconds: 10,
    maxSeconds: 300,
    defaultSeconds: 60,
    delayMs: 5000,
    guardExtraMs: 5000,
    noteMax: 80,
    staleMs: 30000,
    keepResults: 5,
    topN: 10,
    eventRing: 256,
    eventWindowMs: 500,
    maxViews: 8,
    stallPeriodMs: 4,
    stallMinMs: 8,
    unreliablePct: 2,
});

export const VBLANK_KEYS = Object.freeze(['1', '2', '3', '4', '5-8', '9-16', '17+']);
export const STALL_EDGES_MS = Object.freeze([8, 16, 33, 50, 100, 200]);

/** `x` rounded to `digits` decimals (0 for a non-finite input) */
export function round(x, digits) {
    if (!Number.isFinite(x))
        return 0;
    const f = 10 ** digits;
    return Math.round(x * f) / f;
}

/** Index into VBLANK_KEYS for a presentation gap of `k` refresh intervals */
export function vblankBucketIndex(k) {
    if (k <= 1)
        return 0;
    if (k <= 4)
        return k - 1;
    if (k <= 8)
        return 4;
    if (k <= 16)
        return 5;
    return 6;
}

/** Index of the largest STALL_EDGES_MS edge <= ms, or -1 below the first */
export function stallBucketIndex(ms) {
    for (let i = STALL_EDGES_MS.length - 1; i >= 0; i--) {
        if (ms >= STALL_EDGES_MS[i])
            return i;
    }
    return -1;
}

/**
 * Fixed-bin histogram of microsecond values: 0.1 ms bins up to 50 ms plus one
 * overflow bin. Percentiles are nearest-rank, read off the bin midpoint and
 * capped at the exact maximum, so they are within 0.05 ms below 50 ms.
 */
export class Histogram {
    #binUs;
    #bins;
    #overflow = 0;
    #count = 0;
    #maxUs = 0;

    constructor(binUs = 100, maxUs = 50000) {
        this.#binUs = binUs;
        this.#bins = new Uint32Array(Math.ceil(maxUs / binUs));
    }

    add(us) {
        if (!(us > 0))
            us = 0;
        const i = Math.floor(us / this.#binUs);
        if (i < this.#bins.length)
            this.#bins[i]++;
        else
            this.#overflow++;
        this.#count++;
        if (us > this.#maxUs)
            this.#maxUs = us;
    }

    get count() {
        return this.#count;
    }

    get maxMs() {
        return this.#maxUs / 1000;
    }

    percentileMs(p) {
        if (this.#count === 0)
            return 0;
        const rank = Math.max(1, Math.ceil(p / 100 * this.#count));
        let seen = 0;
        for (let i = 0; i < this.#bins.length; i++) {
            seen += this.#bins[i];
            if (seen >= rank)
                return Math.min((i + 0.5) * this.#binUs, this.#maxUs) / 1000;
        }
        return this.maxMs;
    }
}

/**
 * The `n` highest-scoring rows of `width` numbers each, kept in a preallocated
 * Float64Array. claim() hands out a row index for the caller to fill (or -1),
 * so recording a row never allocates.
 */
export class TopN {
    #n;
    #scores;
    #used = 0;
    #minIdx = 0;

    constructor(n, width) {
        this.#n = n;
        this.#scores = new Float64Array(n);
        this.rows = new Float64Array(n * width);
    }

    claim(score) {
        if (this.#used < this.#n) {
            const i = this.#used++;
            this.#scores[i] = score;
            if (this.#used === this.#n)
                this.#findMin();
            return i;
        }
        if (score <= this.#scores[this.#minIdx])
            return -1;
        const i = this.#minIdx;
        this.#scores[i] = score;
        this.#findMin();
        return i;
    }

    #findMin() {
        let m = 0;
        for (let i = 1; i < this.#used; i++) {
            if (this.#scores[i] < this.#scores[m])
                m = i;
        }
        this.#minIdx = m;
    }

    /** row indexes in use, highest score first (allocates: call at stop) */
    order() {
        const idx = [];
        for (let i = 0; i < this.#used; i++)
            idx.push(i);
        return idx.sort((a, b) => this.#scores[b] - this.#scores[a]);
    }
}

/**
 * Validates a `frame-probe-request` value written by prefs. Values from prefs
 * are not trusted: seconds are clamped, the note is cut, and a request whose
 * id is more than 30 s away from `nowMs` is stale (written while the shell
 * was not listening).
 */
export function parseRequest(text, nowMs) {
    if (!text)
        return {kind: 'ignore', reason: 'empty'};
    let o;
    try {
        o = JSON.parse(text);
    } catch {
        return {kind: 'ignore', reason: 'malformed'};
    }
    if (!o || typeof o !== 'object' || Array.isArray(o))
        return {kind: 'ignore', reason: 'malformed'};
    const id = o.id;
    if (typeof id !== 'number' || !Number.isFinite(id))
        return {kind: 'ignore', reason: 'malformed'};
    if (Math.abs(nowMs - id) > LIMITS.staleMs)
        return {kind: 'ignore', reason: 'stale'};
    if (o.stop === true)
        return {kind: 'stop', id};
    if (typeof o.seconds !== 'number' || !Number.isFinite(o.seconds))
        return {kind: 'ignore', reason: 'malformed'};
    const seconds = Math.min(LIMITS.maxSeconds, Math.max(LIMITS.minSeconds, Math.round(o.seconds)));
    const note = typeof o.note === 'string' ? o.note.slice(0, LIMITS.noteMax) : '';
    return {kind: 'start', id, seconds, note};
}

const isObject = x => x !== null && typeof x === 'object' && !Array.isArray(x);

/**
 * The stored results, dropping anything that is not a version-1 result: every
 * saved result has a numeric id, a monitors array and a stalls object, so a
 * record without them was edited by hand.
 */
export function parseResults(text) {
    let list;
    try {
        list = JSON.parse(text);
    } catch {
        return [];
    }
    if (!Array.isArray(list))
        return [];
    return list.filter(e => isObject(e) && e.v === 1 && Number.isFinite(e.id) &&
        Array.isArray(e.monitors) && isObject(e.stalls));
}

/** `result` first, then the older ones, at most `keep` */
export function pushResult(list, result, keep = LIMITS.keepResults) {
    return [result, ...list].slice(0, keep);
}
