// Keep the JSON layout compatible with placement@hsx2note.local. Monitor
// numbers are session-local, and some displays report identical serials.
const STANDALONE = 'placement@hsx2note.local';

export function validId(id) {
    return typeof id === 'string' && /^(overview|[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12})$/.test(id);
}

export function location(output, frame) {
    const {area, key, connector} = output;
    if (area.width <= 0 || area.height <= 0 || frame.width <= 0 || frame.height <= 0)
        return null;
    return {key, connector, dx: frame.x - area.x, dy: frame.y - area.y, w: area.width, h: area.height};
}

export function restore(saved, outputs, primary, frame) {
    if (!saved || !Array.isArray(outputs) || !outputs.length ||
        ![saved.dx, saved.dy, saved.w, saved.h, frame.width, frame.height].every(Number.isFinite) ||
        saved.w <= 0 || saved.h <= 0 || frame.width <= 0 || frame.height <= 0)
        return null;
    const valid = outputs.filter(m => m.area.width > 0 && m.area.height > 0);
    const matches = valid.filter(m => m.key && m.key === saved.key);
    const target = matches.find(m => m.connector && m.connector === saved.connector) ??
        matches[0] ?? valid.find(m => m.index === primary) ?? valid[0];
    if (!target)
        return null;
    const {x, y, width, height} = target.area;
    const axis = (delta, old, size, span) => {
        if (matches.length && old === size && span <= size &&
            delta > -span + Math.min(64, span) && delta <= size - Math.min(64, span))
            return delta;
        return Math.max(0, Math.min(Math.round(delta * size / old), size - span));
    };
    return {index: target.index, x: x + axis(saved.dx, saved.w, width, frame.width),
        y: y + axis(Math.max(0, saved.dy), saved.h, height, frame.height)};
}

// Version 1 of the standalone extension cannot yield. Never run two writers,
// including when a user enables or disables one of them with notes open.
export function watchPlacement(manager, states, start) {
    let release = null;
    const sync = () => {
        const other = manager.lookup(STANDALONE);
        const legacy = other && !other.stateObj?.yieldsToSuite &&
            (other.state === (states.ACTIVE ?? states.ENABLED) ||
             other.state === (states.ACTIVATING ?? states.ENABLING) ||
             other.state === (states.DEACTIVATING ?? states.DISABLING));
        if (legacy) {
            release?.();
            release = null;
        } else if (!release) {
            release = start();
        }
    };
    const id = manager.connect('extension-state-changed', (_, ext) => {
        if (ext.uuid === STANDALONE)
            sync();
    });
    try {
        sync();
    } catch (e) {
        manager.disconnect(id);
        throw e;
    }
    return () => {
        manager.disconnect(id);
        release?.();
    };
}
