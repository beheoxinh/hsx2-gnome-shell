/**
 * Frame probe: text for one saved result. Shared by the shell notification
 * and prefs. Every field may be missing (results come from a settings key).
 */

const num = x => (Number.isFinite(x) ? x : 0);

/** blocks of the main loop of 50 ms or more */
export function longStalls(result) {
    const s = result?.stalls ?? {};
    return num(s['50']) + num(s['100']) + num(s['200']);
}

/** the monitor with the highest share of over-budget frames, or null */
export function worstMonitor(result) {
    const list = Array.isArray(result?.monitors) ? result.monitors.filter(m => m && typeof m === 'object') : [];
    let worst = null;
    for (const m of list) {
        if (!worst || num(m.late?.pct) > num(worst.late?.pct))
            worst = m;
    }
    return worst;
}

/** one line: worst monitor, its p99 main-thread time, % over budget, long stalls */
export function summaryLine(result) {
    const stalls = longStalls(result);
    const stallText = `${stalls} stall${stalls === 1 ? '' : 's'} ≥ 50 ms`;
    const m = worstMonitor(result);
    if (!m)
        return `No frames recorded · ${stallText}`;
    const name = m.connector || m.name || 'monitor';
    return `${name}: p99 ${num(m.cpuMs?.p99)} ms · ${num(m.late?.pct)}% over budget · ${stallText}`;
}
