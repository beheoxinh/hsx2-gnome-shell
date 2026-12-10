/**
 * Frame probe recorder: main-thread time of every frame on every stage view,
 * plus main-loop stalls, for one bounded recording.
 *
 * Nothing is connected outside start()..stop(). While recording, every
 * handler writes into buffers allocated by start(): typed arrays, one
 * Histogram and one TopN per view. The view → slot Map is the only structure
 * that grows, and only when a view is seen for the first time.
 *
 * Frame timing basis ('budget'): on Shell 50 the deadline and the expected
 * presentation time of a Clutter.Frame cannot be read from JS (their int64 is
 * an un-annotated IN pointer), and the stage `presented` signal is not
 * introspectable. So a frame is late when its main-thread time is over one
 * refresh interval (it cannot make the next vblank), and vblank gaps follow
 * the after-paint cadence of the same view. Both are lower bounds of what the
 * display really dropped.
 */
import GLib from 'gi://GLib';

import {LIMITS, VBLANK_KEYS, STALL_EDGES_MS, Histogram, TopN, round, vblankBucketIndex, stallBucketIndex}
    from './stats.js';

const GROUPS = ['overview', 'workspace', 'windowCreated', 'focus', 'monitors'];
const MONITORS = GROUPS.indexOf('monitors');

// frame row in TopN: t (µs since start), cpu, update, prepare, paint, late, event code
const FRAME_ROW = 7;
// stall row in TopN: t (µs since start), lag, event code
const STALL_ROW = 3;

// handler kinds
const BEFORE_UPDATE = 0;
const PREPARE_FRAME = 1;
const BEFORE_PAINT = 2;
const AFTER_PAINT = 3;
const SKIPPED_PAINT = 4;
const FRAME_SIGNALS = ['before-update', 'prepare-frame', 'before-paint', 'after-paint', 'skipped-paint'];

const GLIB_TIMERS = Object.freeze({
    add: (ms, fn) => GLib.timeout_add(GLib.PRIORITY_HIGH, ms, fn),
    remove: id => GLib.source_remove(id),
});

let liveCount = 0;

/** handlers and timers connected right now by every recorder of this module */
export function liveHandles() {
    return liveCount;
}

const AT_NULL = 0;
const AT_CLKTCK = 17;
const DEFAULT_CLK_TCK = 100;

/**
 * The AT_CLKTCK entry of an aux vector (pairs of unsigned longs of
 * `wordBytes` each, in native byte order, ended by AT_NULL), or 100 when it
 * is missing or not a plausible tick rate.
 */
export function clockTicksFromAuxv(bytes, wordBytes = 8) {
    if (!(bytes instanceof Uint8Array) || bytes.byteLength % (2 * wordBytes) !== 0)
        return DEFAULT_CLK_TCK;
    // copy: typed views need an aligned offset
    const buffer = bytes.slice().buffer;
    const words = wordBytes === 4
        ? Array.from(new Uint32Array(buffer))
        : Array.from(new BigUint64Array(buffer), Number);
    for (let i = 0; i + 1 < words.length; i += 2) {
        if (words[i] === AT_NULL)
            break;
        if (words[i] === AT_CLKTCK) {
            const hz = words[i + 1];
            return Number.isInteger(hz) && hz > 0 && hz <= 100000 ? hz : DEFAULT_CLK_TCK;
        }
    }
    return DEFAULT_CLK_TCK;
}

let clockTicks = 0;

/**
 * Clock ticks per second of /proc/self/stat (sysconf(_SC_CLK_TCK)), read
 * once from /proc/self/auxv on the first measurement: no process is spawned.
 */
export function clockTicksPerSec() {
    if (!clockTicks) {
        let bytes = null;
        try {
            [, bytes] = GLib.file_get_contents('/proc/self/auxv');
        } catch {}
        clockTicks = clockTicksFromAuxv(bytes, GLib.SIZEOF_LONG === 4 ? 4 : 8);
    }
    return clockTicks;
}

/** utime + stime of this process, in clock ticks, from /proc/self/stat */
export function readProcSelfTicks() {
    const [ok, bytes] = GLib.file_get_contents('/proc/self/stat');
    if (!ok)
        return 0;
    const text = new TextDecoder().decode(bytes);
    // the command name (field 2) is in parentheses and may hold spaces
    const fields = text.slice(text.lastIndexOf(')') + 2).split(' ');
    // fields[0] is field 3 (state): utime is field 14, stime field 15
    const ticks = Number(fields[11]) + Number(fields[12]);
    return Number.isFinite(ticks) ? ticks : 0;
}

class ViewSlot {
    constructor(info) {
        this.connector = String(info.connector ?? '');
        this.name = String(info.name ?? '');
        this.refreshHz = Number(info.refreshHz) || 0;
        this.scale = Number(info.scale) || 1;
        this.budgetUs = this.refreshHz > 0 && Number.isFinite(this.refreshHz) ? 1e6 / this.refreshHz : 0;
        // before-update, prepare-frame, before-paint of the pending frame (0 = none)
        this.marks = new Float64Array(3);
        this.lastPaint = 0;
        this.frames = 0;
        this.skipped = 0;
        this.noTiming = 0;
        this.lateCount = 0;
        this.lateSumUs = 0;
        this.hist = new Histogram();
        this.top = new TopN(LIMITS.topN, FRAME_ROW);
        this.gaps = new Uint32Array(VBLANK_KEYS.length);
        // set by monitors-changed; cleared when the slot's view paints again
        this.vacant = false;
    }

    /** a new view of the same monitor takes over: nothing pending carries over */
    adopt() {
        this.vacant = false;
        this.marks.fill(0);
        this.lastPaint = 0;
    }
}

export class FrameRecorder {
    #stage;
    #describeView;
    #events;
    #now;
    #timers;
    #readCpuTicks;
    #ticksPerSec;
    #onError;

    #recording = false;
    #failed = false;
    #error = null;
    #stageIds = [];
    #eventIds = [];
    #timerId = 0;

    #startUs = 0;
    #startTicks = 0;
    #selfUs = 0;
    #slots = null;
    #slotList = null;
    #viewsDropped = 0;

    #evT = null;
    #evC = null;
    #evHead = 0;
    #evLen = 0;
    #groupCounts = null;
    #groupOf = null;

    #lastTick = 0;
    #stallBuckets = null;
    #stallMaxUs = 0;
    #stallTotalUs = 0;
    #stallTop = null;

    constructor({stage, describeView, events = [], now = GLib.get_monotonic_time, timers = GLIB_TIMERS,
        readCpuTicks = readProcSelfTicks, ticksPerSec = clockTicksPerSec(), onError = () => {}}) {
        this.#stage = stage;
        this.#describeView = describeView;
        this.#events = events.slice(0, 255);
        this.#now = now;
        this.#timers = timers;
        this.#readCpuTicks = readCpuTicks;
        this.#ticksPerSec = ticksPerSec;
        this.#onError = onError;
    }

    get recording() {
        return this.#recording;
    }

    start(_request = {}) {
        if (this.#recording)
            throw new Error('frame recorder already recording');
        this.#failed = false;
        this.#error = null;
        this.#selfUs = 0;
        this.#slots = new Map();
        this.#slotList = [];
        this.#viewsDropped = 0;
        this.#evT = new Float64Array(LIMITS.eventRing);
        this.#evC = new Uint8Array(LIMITS.eventRing);
        this.#evHead = 0;
        this.#evLen = 0;
        this.#groupCounts = new Uint32Array(GROUPS.length);
        this.#groupOf = Uint8Array.from(this.#events, e => Math.max(0, GROUPS.indexOf(e.group)));
        this.#stallBuckets = new Uint32Array(STALL_EDGES_MS.length);
        this.#stallMaxUs = 0;
        this.#stallTotalUs = 0;
        this.#stallTop = new TopN(LIMITS.topN, STALL_ROW);

        this.#startTicks = this.#readCpuTicks();
        this.#startUs = this.#now();
        this.#lastTick = this.#startUs;
        this.#recording = true;

        // each id is kept as soon as it exists: a connect that throws midway
        // leaves nothing connected behind
        try {
            const s = this.#stage;
            const frame = (kind, after = false) => {
                const fn = (_s, view) => this.#onFrame(kind, view);
                const signal = FRAME_SIGNALS[kind];
                this.#stageIds.push(after ? s.connect_after(signal, fn) : s.connect(signal, fn));
                liveCount++;
            };
            frame(BEFORE_UPDATE);
            frame(PREPARE_FRAME);
            frame(BEFORE_PAINT);
            frame(AFTER_PAINT, true);
            frame(SKIPPED_PAINT);
            this.#events.forEach((e, i) => {
                this.#eventIds.push(e.target.connect(e.signal, () => this.#onEvent(i)));
                liveCount++;
            });
            this.#timerId = this.#timers.add(LIMITS.stallPeriodMs, () => this.#onTick());
            liveCount++;
        } catch (e) {
            this.#recording = false;
            this.#release();
            throw e;
        }
    }

    /** the measurement, or null when not recording */
    stop(reason) {
        if (!this.#recording)
            return null;
        const endUs = this.#now();
        const endTicks = this.#readCpuTicks();
        this.#recording = false;
        this.#release();
        const body = this.#body(reason, endUs, endTicks);
        this.#slots = this.#slotList = null;
        this.#evT = this.#evC = this.#groupCounts = this.#groupOf = null;
        this.#stallBuckets = this.#stallTop = null;
        return body;
    }

    #release() {
        for (const id of this.#stageIds) {
            this.#stage.disconnect(id);
            liveCount--;
        }
        this.#stageIds = [];
        this.#eventIds.forEach((id, i) => {
            this.#events[i].target.disconnect(id);
            liveCount--;
        });
        this.#eventIds = [];
        if (this.#timerId) {
            this.#timers.remove(this.#timerId);
            this.#timerId = 0;
            liveCount--;
        }
    }

    #fail(e) {
        if (this.#failed)
            return;
        this.#failed = true;
        this.#error = String(e?.message ?? e);
        this.#onError(e);
    }

    /**
     * The slot of `view`. monitors-changed rebuilds every stage view, so a
     * view seen for the first time takes over the vacant slot of the same
     * connector and refresh rate; a slot is vacant only between a
     * monitors-changed and the next paint of its own view, so two live views
     * of one connector (mirroring) never share a slot.
     */
    #slotFor(view) {
        let slot = this.#slots.get(view);
        if (slot !== undefined) {
            if (slot)
                slot.vacant = false;
            return slot;
        }
        const info = this.#describeView(view);
        const connector = String(info.connector ?? ''), refreshHz = Number(info.refreshHz) || 0;
        slot = this.#slotList.find(s => s.vacant && s.connector === connector && s.refreshHz === refreshHz) ?? null;
        if (slot) {
            slot.adopt();
        } else if (this.#slotList.length >= LIMITS.maxViews) {
            this.#viewsDropped++;
        } else {
            slot = new ViewSlot(info);
            this.#slotList.push(slot);
        }
        this.#slots.set(view, slot);
        return slot;
    }

    // Every handler body, clock reads included, runs inside try: an error is
    // reported once through #fail and never reaches the stage emission.
    #onFrame(kind, view) {
        if (!this.#recording || this.#failed)
            return;
        try {
            const t = this.#now();
            const slot = this.#slotFor(view);
            if (slot)
                this.#frameMark(slot, kind, t);
            this.#selfUs += this.#now() - t;
        } catch (e) {
            this.#fail(e);
        }
    }

    #frameMark(slot, kind, t) {
        const m = slot.marks;
        switch (kind) {
        case BEFORE_UPDATE:
            m[0] = t;
            m[1] = 0;
            m[2] = 0;
            return;
        case PREPARE_FRAME:
            if (m[0] > 0)
                m[1] = t;
            return;
        case BEFORE_PAINT:
            if (m[0] > 0)
                m[2] = t;
            return;
        case SKIPPED_PAINT:
            slot.skipped++;
            m[0] = 0;
            return;
        case AFTER_PAINT:
            if (m[0] > 0)
                this.#frameDone(slot, t);
        }
    }

    #frameDone(slot, t) {
        const m = slot.marks;
        // a phase without its mark lasts 0; its time goes to the next phase
        let prev = m[0];
        const updateUs = m[1] > 0 ? m[1] - prev : 0;
        if (m[1] > 0)
            prev = m[1];
        const prepareUs = m[2] > 0 ? m[2] - prev : 0;
        if (m[2] > 0)
            prev = m[2];
        const paintUs = t - prev;
        const cpuUs = t - m[0];
        m[0] = m[1] = m[2] = 0;

        slot.frames++;
        slot.hist.add(cpuUs);
        let lateUs = 0;
        if (slot.budgetUs > 0) {
            if (cpuUs > slot.budgetUs) {
                lateUs = cpuUs - slot.budgetUs;
                slot.lateCount++;
                slot.lateSumUs += lateUs;
            }
            const gap = t - slot.lastPaint;
            if (slot.lastPaint > 0 && gap > 0)
                slot.gaps[vblankBucketIndex(Math.round(gap / slot.budgetUs))]++;
        } else {
            slot.noTiming++;
        }
        slot.lastPaint = t;

        const r = slot.top.claim(cpuUs);
        if (r < 0)
            return;
        const rows = slot.top.rows, o = r * FRAME_ROW;
        rows[o] = t - this.#startUs;
        rows[o + 1] = cpuUs;
        rows[o + 2] = updateUs;
        rows[o + 3] = prepareUs;
        rows[o + 4] = paintUs;
        rows[o + 5] = lateUs;
        rows[o + 6] = this.#eventAt(t);
    }

    #onEvent(i) {
        if (!this.#recording || this.#failed)
            return;
        try {
            const t = this.#now();
            this.#evT[this.#evHead] = t;
            this.#evC[this.#evHead] = i + 1;
            this.#evHead = (this.#evHead + 1) % LIMITS.eventRing;
            if (this.#evLen < LIMITS.eventRing)
                this.#evLen++;
            this.#groupCounts[this.#groupOf[i]]++;
            if (this.#groupOf[i] === MONITORS) {
                for (const slot of this.#slotList)
                    slot.vacant = true;
            }
            this.#selfUs += this.#now() - t;
        } catch (e) {
            this.#fail(e);
        }
    }

    /** code (index + 1) of the newest event at most 500 ms before `t`, or 0 */
    #eventAt(t) {
        const n = LIMITS.eventRing;
        for (let j = 0; j < this.#evLen; j++) {
            const k = (this.#evHead - 1 - j + n) % n;
            const et = this.#evT[k];
            if (et > t)
                continue;
            return t - et <= LIMITS.eventWindowMs * 1000 ? this.#evC[k] : 0;
        }
        return 0;
    }

    #onTick() {
        if (!this.#recording || this.#failed)
            return false;
        try {
            const t = this.#now();
            const lagUs = t - this.#lastTick - LIMITS.stallPeriodMs * 1000;
            this.#lastTick = t;
            if (lagUs >= LIMITS.stallMinMs * 1000) {
                this.#stallBuckets[stallBucketIndex(lagUs / 1000)]++;
                if (lagUs > this.#stallMaxUs)
                    this.#stallMaxUs = lagUs;
                this.#stallTotalUs += lagUs;
                const r = this.#stallTop.claim(lagUs);
                if (r >= 0) {
                    const rows = this.#stallTop.rows, o = r * STALL_ROW;
                    rows[o] = t - this.#startUs;
                    rows[o + 1] = lagUs;
                    rows[o + 2] = this.#eventAt(t);
                }
            }
            this.#selfUs += this.#now() - t;
        } catch (e) {
            this.#fail(e);
            return false;
        }
        return true;
    }

    #eventName(code) {
        return code > 0 ? this.#events[code - 1]?.name ?? null : null;
    }

    #body(reason, endUs, endTicks) {
        const elapsedUs = endUs - this.#startUs;
        const elapsedSec = elapsedUs / 1e6;
        const shellCpuPct = elapsedSec > 0
            ? (endTicks - this.#startTicks) / this.#ticksPerSec / elapsedSec * 100 : 0;
        const probeSelfPct = round(elapsedUs > 0 ? this.#selfUs / elapsedUs * 100 : 0, 1);
        const ms = us => round(us / 1000, 1);
        const sec = us => round(us / 1e6, 2);

        const monitors = [];
        for (const slot of this.#slotList) {
            const timed = slot.frames - slot.noTiming;
            const vblankGaps = {};
            VBLANK_KEYS.forEach((k, i) => (vblankGaps[k] = slot.gaps[i]));
            const rows = slot.top.rows;
            monitors.push({
                connector: slot.connector,
                name: slot.name,
                refreshHz: round(slot.refreshHz, 2),
                scale: slot.scale,
                frames: slot.frames,
                skipped: slot.skipped,
                noTiming: slot.noTiming,
                cpuMs: {
                    p50: round(slot.hist.percentileMs(50), 1),
                    p95: round(slot.hist.percentileMs(95), 1),
                    p99: round(slot.hist.percentileMs(99), 1),
                    max: round(slot.hist.maxMs, 1),
                },
                late: {
                    count: slot.lateCount,
                    pct: timed > 0 ? round(slot.lateCount / timed * 100, 2) : 0,
                    sumMs: ms(slot.lateSumUs),
                },
                vblankGaps,
                worst: slot.top.order().map(r => {
                    const o = r * FRAME_ROW;
                    return {
                        t: sec(rows[o]),
                        cpuMs: ms(rows[o + 1]),
                        updateMs: ms(rows[o + 2]),
                        prepareMs: ms(rows[o + 3]),
                        paintMs: ms(rows[o + 4]),
                        lateMs: ms(rows[o + 5]),
                        event: this.#eventName(rows[o + 6]),
                    };
                }),
            });
        }

        const stalls = {};
        STALL_EDGES_MS.forEach((edge, i) => (stalls[String(edge)] = this.#stallBuckets[i]));
        stalls.maxMs = ms(this.#stallMaxUs);
        stalls.totalMs = ms(this.#stallTotalUs);
        const srows = this.#stallTop.rows;
        stalls.worst = this.#stallTop.order().map(r => {
            const o = r * STALL_ROW;
            return {t: sec(srows[o]), ms: ms(srows[o + 1]), event: this.#eventName(srows[o + 2])};
        });

        const events = {};
        GROUPS.forEach((g, i) => (events[g] = this.#groupCounts[i]));

        return {
            elapsed: sec(elapsedUs),
            stoppedBy: reason,
            error: this.#error,
            lateBasis: 'budget',
            shellCpuPct: round(shellCpuPct, 1),
            probeSelfPct,
            unreliable: probeSelfPct > LIMITS.unreliablePct,
            viewsDropped: this.#viewsDropped,
            monitors,
            stalls,
            events,
        };
    }
}
