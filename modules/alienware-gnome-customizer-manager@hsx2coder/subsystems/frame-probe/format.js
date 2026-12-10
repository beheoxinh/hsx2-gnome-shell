/**
 * Frame probe: text for one saved result. Shared by the shell notification
 * and prefs. Every field may be missing (results come from a settings key).
 */
import {LIMITS} from './stats.js';

// A missing number prints as '–', never as an invented 0. Saved values are
// already rounded; a hand-edited key may not be, so text keeps 2 decimals.
const num = x => (Number.isFinite(x) ? x : 0);
const show = x => (Number.isFinite(x) ? String(Math.round(x * 100) / 100) : '–');
const obj = x => (x && typeof x === 'object' ? x : {});
const objects = list => (Array.isArray(list) ? list.filter(x => x && typeof x === 'object') : []);

/** sum of the finite values under `keys`, NaN when none is finite */
function sumOf(o, keys) {
    const values = keys.map(k => o[k]).filter(Number.isFinite);
    return values.length ? Math.round(values.reduce((a, b) => a + b, 0) * 10) / 10 : NaN;
}

/**
 * Whether a frame-probe-state still describes a run in progress. A state
 * left at waiting/recording by a shell that restarted mid-run counts as
 * finished once its guard timer would have fired, so prefs never keeps a
 * Stop button that nothing listens to.
 */
export function isRunActive(state, nowMs) {
    const s = obj(state);
    return (s.phase === 'waiting' || s.phase === 'recording') &&
        Number.isFinite(s.endsAt) &&
        nowMs <= s.endsAt + LIMITS.guardExtraMs + LIMITS.delayMs;
}

// state errors the controller writes; prefs translates the text
const ERRORS = Object.freeze({
    locked: 'Not started: the screen was locked',
    cancelled: 'Cancelled before recording started',
    disabled: 'Cancelled: the extension was turned off before recording started',
    timeout: 'Cancelled: recording did not start in time',
});

/**
 * Status text for a known state error, or null. Only own keys count: a
 * hand-edited state such as {"error": "toString"} is an unknown error, not a
 * function from the prototype.
 */
export function errorMessage(error) {
    return typeof error === 'string' && Object.hasOwn(ERRORS, error) ? ERRORS[error] : null;
}

/**
 * Whether the shell acted on a request prefs wrote, judged from
 * frame-probe-state before and after. A start is answered by a state that
 * carries its id (waiting, or error: locked); a stop by any new state of the
 * run it stops (done, or error: cancelled). Nothing answers when the running
 * shell has code from before an update, or the extension is off.
 */
export function isAnswered(request, beforeText, nowText) {
    if (!request || typeof request !== 'object' || nowText === beforeText)
        return false;
    if (request.stop)
        return true;
    let state = null;
    try {
        state = JSON.parse(nowText);
    } catch {
        return false;
    }
    return obj(state).id === request.id;
}

/** blocks of the main loop of 50 ms or more; NaN when the result has no stall counts */
export function longStalls(result) {
    return sumOf(obj(result?.stalls), ['50', '100', '200']);
}

/** the monitor with the highest share of over-budget frames, or null */
export function worstMonitor(result) {
    let worst = null;
    for (const m of objects(result?.monitors)) {
        if (!worst || num(m.late?.pct) > num(worst.late?.pct))
            worst = m;
    }
    return worst;
}

/** one line: worst monitor, its p99 main-thread time, % over budget, long stalls */
export function summaryLine(result) {
    const stalls = longStalls(result);
    const stallText = `${show(stalls)} stall${stalls === 1 ? '' : 's'} ≥ 50 ms`;
    const m = worstMonitor(result);
    if (!m)
        return `No frames recorded · ${stallText}`;
    const name = m.connector || m.name || 'monitor';
    return `${name}: p99 ${show(m.cpuMs?.p99)} ms · ${show(m.late?.pct)}% over budget · ${stallText}`;
}

function monitorLine(m) {
    const cpu = obj(m.cpuMs), late = obj(m.late);
    const gaps = sumOf(obj(m.vblankGaps), ['2', '3', '4']);
    let line = `${m.connector || m.name || '–'} · ${show(m.refreshHz)} Hz · ${show(m.frames)} frames` +
        ` · p50 ${show(cpu.p50)} · p95 ${show(cpu.p95)} · p99 ${show(cpu.p99)} · max ${show(cpu.max)} ms` +
        ` · over budget ${show(late.count)} (${show(late.pct)}%) · vblank gaps 2–4: ${show(gaps)}`;
    if (m.noTiming > 0)
        line += ` · no refresh rate: ${m.noTiming}`;
    return line;
}

function worstFramesLine(monitors) {
    const frames = [];
    for (const m of monitors) {
        for (const w of objects(m.worst))
            frames.push({...w, hz: m.refreshHz});
    }
    frames.sort((a, b) => num(b.cpuMs) - num(a.cpuMs));
    const text = frames.slice(0, 3).map(w =>
        `${show(w.t)} s ${show(w.cpuMs)} ms on ${show(w.hz)} Hz` +
        ` (update ${show(w.updateMs)}, paint ${show(w.paintMs)}${w.event ? `, ${w.event}` : ''})`);
    return `Worst frames: ${text.length ? text.join(' · ') : '–'}`;
}

function stallsLine(stalls) {
    const s = obj(stalls);
    const worst = objects(s.worst)[0];
    let line = `Main loop blocked ≥ 16 ms: ${show(sumOf(s, ['16', '33', '50', '100', '200']))}` +
        ` · ≥ 50 ms: ${show(sumOf(s, ['50', '100', '200']))} · max ${show(s.maxMs)} ms`;
    if (worst)
        line += ` · worst at ${show(worst.t)} s${worst.event ? ` (${worst.event})` : ''}`;
    return line;
}

/**
 * The expanded view of one result: a line per monitor, then main loop, worst
 * frames, probe cost. probeSelfPct is the time inside the probe's handlers
 * only; the wakeups of the 4 ms stall timer cost more shell CPU than that and
 * are not in it, so the line says so.
 */
export function detailLines(result) {
    const r = obj(result);
    const monitors = objects(r.monitors);
    const lines = [];
    if (r.error)
        lines.push(`Stopped by an error: ${r.error}`);
    if (!monitors.length)
        lines.push('No frames recorded');
    lines.push(...monitors.map(monitorLine));
    if (r.viewsDropped > 0)
        lines.push(`${r.viewsDropped} more monitor(s) not measured (limit ${LIMITS.maxViews})`);
    lines.push(stallsLine(r.stalls));
    lines.push(worstFramesLine(monitors));
    lines.push(`Probe handlers ${show(r.probeSelfPct)}% of the run, 4 ms timer wakeups not counted` +
        `${r.unreliable ? ` (over ${LIMITS.unreliablePct}%: numbers less reliable)` : ''}` +
        ` · shell CPU ${show(r.shellCpuPct)}% of one core`);
    return lines;
}
