// Pure DisplayConfig planner. All tuples follow org.gnome.Mutter.DisplayConfig;
// hardware feasibility is still checked by Mutter's VERIFY before any apply.
const close = (a, b) => Math.abs(a - b) < 0.00001;
const clone = value => JSON.parse(JSON.stringify(value));
const identity = monitors => monitors.map(m => JSON.stringify(m[0])).sort().join('|');
const available = state => state[1].filter(m => !m[2]['is-for-lease']);
const supports = (mode, scale) => mode[5].some(s => close(s, scale));
const logicalFor = (state, connector) => state[2].find(l => l[5].some(s => s[0] === connector));

function monitorProperties(monitor) {
    const props = monitor[2];
    const result = {};
    if ('is-underscanning' in props)
        result.underscanning = props['is-underscanning'];
    for (const key of ['color-mode', 'rgb-range']) {
        if (key in props)
            result[key] = props[key];
    }
    return result;
}

function configuration(state, logicals) {
    const properties = {};
    if (state[3]['supports-changing-layout-mode'])
        properties['layout-mode'] = state[3]['layout-mode'] ?? 1;
    const leased = state[1].filter(m => m[2]['is-for-lease']).map(m => m[0]);
    if (leased.length)
        properties['monitors-for-lease'] = clone(leased);
    return {logicals, properties};
}

export function captureExtend(state) {
    const monitors = available(state);
    if (state[2].length < 2 || state[2].length !== monitors.length ||
        state[2].some(l => l[5].length !== 1))
        return null;
    const logicals = state[2].map(l => {
        const m = monitors.find(candidate => candidate[0][0] === l[5][0][0]);
        const current = m?.[1].find(mode => mode[6]['is-current']);
        return current ? [...l.slice(0, 5), [[m[0][0], current[0], monitorProperties(m)]]] : null;
    });
    if (logicals.some(l => !l))
        return null;
    return {version: 1, identities: identity(monitors),
        layoutMode: state[3]['layout-mode'] ?? 1, logicals};
}

export function validProfile(state, profile) {
    const monitors = available(state);
    if (profile?.version !== 1 || profile.identities !== identity(monitors) ||
        profile.layoutMode !== (state[3]['layout-mode'] ?? 1) ||
        !Array.isArray(profile.logicals) || profile.logicals.length !== monitors.length)
        return false;
    const connectors = new Set();
    let primaries = 0;
    for (const l of profile.logicals) {
        if (!Array.isArray(l) || l.length !== 6 ||
            !l.slice(0, 2).every(n => Number.isInteger(n) && n >= 0) ||
            !Number.isFinite(l[2]) || l[2] <= 0 ||
            !Number.isInteger(l[3]) || l[3] < 0 || l[3] > 7 ||
            typeof l[4] !== 'boolean' || !Array.isArray(l[5]) || l[5].length !== 1)
            return false;
        const entry = l[5][0];
        if (!Array.isArray(entry) || entry.length !== 3 ||
            !entry[2] || typeof entry[2] !== 'object')
            return false;
        const m = monitors.find(candidate => candidate[0][0] === entry[0]);
        // Mode IDs and supported scales can change after reconnect/negotiation.
        // They must not invalidate the independently saved arrangement.
        if (!m?.[1].length || typeof entry[1] !== 'string' || connectors.has(entry[0]))
            return false;
        connectors.add(entry[0]);
        primaries += Number(l[4]);
    }
    return primaries === 1;
}

function primaryConnector(state, profile) {
    return profile?.logicals.find(l => l[4])?.[5][0][0] ??
        state[2].find(l => l[4])?.[5][0]?.[0] ?? available(state)[0]?.[0][0];
}

function preferredMode(state, monitor) {
    // A mirrored current mode is not the output's independent native mode.
    const independent = logicalFor(state, monitor[0][0])?.[5].length === 1;
    return (independent && monitor[1].find(m => m[6]['is-current'])) ||
        monitor[1].find(m => m[6]['is-preferred']) || monitor[1][0];
}

function closestScale(scales, wanted) {
    return [...scales].sort((a, b) => Math.abs(a - wanted) - Math.abs(b - wanted) || a - b)[0];
}

function mirrorLayout(state, monitors, profile, primary) {
    if (monitors.length < 2)
        throw new Error('Connect at least two displays to use Mirror.');
    const main = monitors.find(m => m[0][0] === primary) ?? monitors[0];
    const ordered = [main, ...monitors.filter(m => m !== main)];
    const base = profile?.logicals.find(l => l[5][0][0] === main[0][0]) ??
        logicalFor(state, main[0][0]);
    const wantedScale = base?.[2] ?? preferredMode(state, main)?.[4] ?? 1;
    const wantedMode = preferredMode(state, main);
    const candidates = [];
    for (const mode of main[1]) {
        const groups = ordered.map(m => m[1].filter(other =>
            other[1] === mode[1] && other[2] === mode[2]));
        if (groups.some(group => !group.length))
            continue;
        for (const scale of mode[5]) {
            if (groups.some(group => !group.some(m => supports(m, scale))))
                continue;
            const chosen = groups.map((group, index) => {
                const reference = preferredMode(state, ordered[index]);
                return group.filter(m => supports(m, scale)).sort((a, b) =>
                    Number(Boolean(a[6]['is-interlaced'])) - Number(Boolean(b[6]['is-interlaced'])) ||
                    Number(a[6]['refresh-rate-mode'] === 'variable') - Number(b[6]['refresh-rate-mode'] === 'variable') ||
                    Math.abs(a[3] - 60) - Math.abs(b[3] - 60) ||
                    Number(b[0] === reference[0]) - Number(a[0] === reference[0]))[0];
            });
            candidates.push({scale, chosen, area: mode[1] * mode[2],
                unsafe: chosen.filter(m => m[6]['is-interlaced'] || m[6]['refresh-rate-mode'] === 'variable').length,
                near60: chosen.every(m => Math.abs(m[3] - 60) < 1),
                native: mode[1] === wantedMode[1] && mode[2] === wantedMode[2]});
        }
    }
    candidates.sort((a, b) => a.unsafe - b.unsafe || Number(b.near60) - Number(a.near60) ||
        Math.abs(a.scale - wantedScale) - Math.abs(b.scale - wantedScale) ||
        Number(b.native) - Number(a.native) || b.area - a.area);
    const best = candidates[0];
    if (!best)
        throw new Error('These displays have no compatible shared Mirror resolution and scale.');
    // Mutter marks the first physical output in the primary logical as primary.
    return [[0, 0, best.scale, base?.[3] ?? 0, true, ordered.map((m, i) =>
        [m[0][0], best.chosen[i][0], monitorProperties(m)])]];
}

export function planLayout(id, state, saved = null) {
    const monitors = available(state);
    const profile = validProfile(state, saved) ? saved : null;
    const primary = primaryConnector(state, profile);
    if (id === 'mirror')
        return configuration(state, mirrorLayout(state, monitors, profile, primary));
    if (!['extend', 'external', 'builtin'].includes(id))
        throw new Error('Unknown display mode.');
    const targets = monitors.filter(m => id === 'extend' ||
        Boolean(m[2]['is-builtin']) === (id === 'builtin'));
    if (!targets.length)
        throw new Error('No connected display is available for this mode.');
    if (profile) {
        const restored = clone(profile.logicals.filter(l => targets.some(m => m[0][0] === l[5][0][0])));
        const modes = restored.map(l => {
            const m = targets.find(candidate => candidate[0][0] === l[5][0][0]);
            const mode = m[1].find(candidate => candidate[0] === l[5][0][1]) ?? preferredMode(state, m);
            l[5][0][1] = mode[0];
            l[2] = closestScale(mode[5], l[2]);
            return mode;
        });
        if (state[3]['global-scale-required']) {
            const wanted = restored.find(l => l[4])?.[2] ?? restored[0][2];
            const shared = closestScale(modes[0][5].filter(s => modes.every(m => supports(m, s))), wanted);
            if (shared === undefined)
                throw new Error('These displays have no compatible global scale.');
            restored.forEach(l => { l[2] = shared; });
        }
        // Preserve x/y independently of mode IDs/scales. Mutter VERIFY rejects
        // any resulting overlap or disconnected layout; never silently repack.
        if (restored.length !== monitors.length) {
            const minX = Math.min(...restored.map(l => l[0]));
            const minY = Math.min(...restored.map(l => l[1]));
            for (const l of restored) {
                l[0] -= minX;
                l[1] -= minY;
            }
            setPrimary(restored, primary);
        }
        return configuration(state, restored);
    }
    targets.sort((a, b) => Number(b[0][0] === primary) - Number(a[0][0] === primary));
    const modes = targets.map(m => preferredMode(state, m));
    if (modes.some(m => !m))
        throw new Error('A connected display has no usable modes.');
    const desired = targets.map((m, i) => logicalFor(state, m[0][0])?.[2] ?? modes[i][4]);
    let shared;
    if (state[3]['global-scale-required']) {
        shared = closestScale(modes[0][5].filter(s => modes.every(m => supports(m, s))), desired[0]);
        if (shared === undefined)
            throw new Error('These displays have no compatible global scale.');
    }
    let x = 0;
    const logicals = targets.map((m, i) => {
        const scale = shared ?? closestScale(modes[i][5], desired[i]);
        const transform = logicalFor(state, m[0][0])?.[3] ?? 0;
        const l = [x, 0, scale, transform, i === 0, [[m[0][0], modes[i][0], monitorProperties(m)]]];
        x += logicalWidth(modes[i], scale, transform, state);
        return l;
    });
    return configuration(state, logicals);
}

function logicalWidth(mode, scale, transform, state) {
    const width = transform % 2 ? mode[2] : mode[1];
    return Math.round(width / ((state[3]['layout-mode'] ?? 1) === 1 ? scale : 1));
}

function setPrimary(logicals, connector) {
    const primary = logicals.find(l => l[5][0][0] === connector) ?? logicals[0];
    for (const l of logicals)
        l[4] = l === primary;
}
