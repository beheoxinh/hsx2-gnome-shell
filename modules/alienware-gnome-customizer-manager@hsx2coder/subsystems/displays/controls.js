import {planLayout, validProfile} from './layout.js';

const activeConnectors = state => state[2].flatMap(l => l[5].map(s => s[0]));
const usable = state => state[1].filter(m => !m[2]['is-for-lease'] && m[1].length);

export function controlsState(manager, state) {
    const monitors = manager.get_monitors?.() ?? [];
    const active = monitors.filter(m => m.is_active());
    const groups = manager.get_logical_monitors?.() ?? [];
    const current = active.length === 1
        ? {id: 'single', title: 'Single Display', icon: 'video-display-symbolic'}
        : groups.length === 1 && active.length > 1
            ? state.modes.find(m => m.id === 'mirror')
            : groups.length > 1 && groups.every(l => l.get_monitors().length === 1)
                ? state.modes.find(m => m.id === 'extend') : null;
    return {...state, current,
        modes: state.modes.filter(m => ['mirror', 'extend'].includes(m.id)),
        displays: monitors.map(m => ({connector: m.get_connector(),
            title: `${m.get_display_name()} · ${m.get_connector()}`,
            enabled: m.is_active(), primary: m.is_primary(), builtin: m.is_builtin(),
            sensitive: !m.is_active() || active.length > 1})),
        // A native Super+P capability is not a per-output enable capability.
        available: monitors.length > 1 || state.available,
        modeAvailable: active.length > 1,
    };
}

export function planDisplays(action, state, saved = null) {
    const monitors = usable(state);
    let selected = activeConnectors(state);
    let id = typeof action === 'string' ? action :
        state[2].length === 1 && selected.length > 1 ? 'mirror' : 'extend';
    if (typeof action === 'object' && action !== null) {
        if (typeof action.enabled !== 'boolean' || !monitors.some(m => m[0][0] === action.connector))
            throw new Error('This display is no longer available.');
        if (selected.includes(action.connector) === action.enabled)
            return null;
        selected = selected.filter(c => c !== action.connector);
        if (action.enabled)
            selected.push(action.connector);
    } else if (!['mirror', 'extend'].includes(action)) {
        throw new Error('Unknown display action.');
    }
    if (!selected.length)
        throw new Error('At least one display must remain enabled.');
    if (selected.some(c => !monitors.some(m => m[0][0] === c)))
        throw new Error('The connected displays changed. Please try again.');
    if (id === 'mirror' && selected.length < 2) {
        if (typeof action === 'string')
            throw new Error('Enable at least two displays to use Mirror.');
        id = 'extend';
    }
    const subset = [state[0], state[1].filter(m => selected.includes(m[0][0]) || m[2]['is-for-lease']),
        state[2], state[3]];
    const profile = subsetProfile(state, subset, saved);
    if (id === 'mirror')
        return planLayout('mirror', subset, profile);
    const plan = planLayout('extend', subset, profile);
    if (!profile) {
        for (const l of plan.logicals) {
            const actual = state[2].find(group => group[5].length === 1 && group[5][0][0] === l[5][0][0]);
            if (actual) {
                l[0] = actual[0];
                l[1] = actual[1];
            }
        }
    }
    const oldPrimary = state[2].find(l => l[4])?.[5][0]?.[0];
    const primary = plan.logicals.find(l => l[5][0][0] === oldPrimary) ??
        plan.logicals.find(l => l[4]) ?? plan.logicals[0];
    plan.logicals.forEach(l => { l[4] = l === primary; });
    arrangeConnected(plan.logicals, state);
    return plan;
}

function subsetProfile(state, subset, saved) {
    if (!validProfile(state, saved))
        return null;
    const monitors = subset[1].filter(m => !m[2]['is-for-lease']);
    const logicals = saved.logicals.filter(l => monitors.some(m => m[0][0] === l[5][0][0]))
        .map(l => [...l.slice(0,5), l[5].map(e => [...e])]);
    const connector = state[2].find(l => l[4])?.[5][0]?.[0];
    const primary = logicals.find(l => l[5][0][0] === connector) ?? logicals.find(l => l[4]) ?? logicals[0];
    logicals.forEach(l => { l[4] = l === primary; });
    return {...saved, identities: monitors.map(m => JSON.stringify(m[0])).sort().join('|'), logicals};
}

function dimensions(l, state) {
    const mode = state[1].find(m => m[0][0] === l[5][0][0])[1].find(m => m[0] === l[5][0][1]);
    const scale = (state[3]['layout-mode'] ?? 1) === 1 ? l[2] : 1;
    return {l, x: l[0], y: l[1], w: Math.round(mode[l[3] % 2 ? 2 : 1] / scale),
        h: Math.round(mode[l[3] % 2 ? 1 : 2] / scale)};
}
const overlap = (a, b) => a.x < b.x + b.w && a.x + a.w > b.x && a.y < b.y + b.h && a.y + a.h > b.y;
const touches = (a, b) => ((a.x + a.w === b.x || b.x + b.w === a.x) &&
    Math.min(a.y + a.h, b.y + b.h) > Math.max(a.y, b.y)) ||
    ((a.y + a.h === b.y || b.y + b.h === a.y) &&
        Math.min(a.x + a.w, b.x + b.w) > Math.max(a.x, b.x));

function arrangeConnected(logicals, state) {
    const rects = logicals.map(l => dimensions(l, state));
    const reached = new Set([rects[0]]);
    for (let i = 0; i < rects.length; i++) {
        for (const r of rects) {
            if ([...reached].some(other => other !== r && touches(r, other)))
                reached.add(r);
        }
    }
    const valid = reached.size === rects.length && !rects.some((r,i) => rects.slice(i+1).some(b => overlap(r,b)));
    if (!valid) {
        const remaining = [...rects].sort((a,b) => a.x - b.x || a.y - b.y);
        const placed = [remaining.shift()];
        while (remaining.length) {
            let best;
            for (const r of remaining) {
                for (const base of placed) {
                    const y = Math.max(base.y - r.h + 1, Math.min(r.y, base.y + base.h - 1));
                    const x = Math.max(base.x - r.w + 1, Math.min(r.x, base.x + base.w - 1));
                    for (const [nx,ny] of [[base.x+base.w,y],[base.x-r.w,y],[x,base.y+base.h],[x,base.y-r.h]]) {
                        const candidate = {...r,x:nx,y:ny};
                        if (placed.some(p => overlap(candidate,p)))
                            continue;
                        const score = (nx-r.x) ** 2 + (ny-r.y) ** 2;
                        if (!best || score < best.score)
                            best = {r, x:nx, y:ny, score};
                    }
                }
            }
            if (!best)
                throw new Error('Cannot arrange the selected displays without overlap.');
            best.r.x = best.x; best.r.y = best.y;
            placed.push(best.r); remaining.splice(remaining.indexOf(best.r),1);
        }
    }
    const minX = Math.min(...rects.map(r=>r.x));
    const minY = Math.min(...rects.map(r=>r.y));
    for (const r of rects) {
        r.l[0] = r.x - minX; r.l[1] = r.y - minY;
    }
}

export function recoveryPlan(state) {
    if (activeConnectors(state).length || state[1].some(m => !m[2]['is-builtin'] && !m[2]['is-for-lease']))
        return null;
    const builtin = usable(state).find(m => m[2]['is-builtin']);
    return builtin ? planLayout('builtin', state) : null;
}

export function matchesPlan(state, plan) {
    if (state[2].length !== plan.logicals.length)
        return false;
    return plan.logicals.every(expected => {
        const actual = state[2].find(l => l[5].some(s=>s[0]===expected[5][0][0]));
        return actual && actual[0] === expected[0] && actual[1] === expected[1] &&
            Math.abs(actual[2] - expected[2]) < 0.00001 && actual[3] === expected[3] && actual[4] === expected[4] &&
            actual[5].length === expected[5].length && expected[5].every(([connector,mode]) =>
                actual[5].some(s=>s[0]===connector) && state[1].some(m => m[0][0]===connector &&
                    m[1].some(candidate=>candidate[0]===mode && candidate[6]['is-current'])));
    });
}
