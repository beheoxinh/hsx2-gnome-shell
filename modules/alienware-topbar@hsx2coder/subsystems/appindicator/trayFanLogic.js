// Pure decisions behind the tray fan: which icons leave the bar, where the fan
// rows go and what each row is called. No imports, so tests can load it.

/** Space kept between a fan row and the monitor edge. */
const EDGE = 8;
/** Space between the fan button and the first row. */
const GAP = 6;
const MAX_ANGLE = 16;
const MAX_CURVE = 96;

/**
 * Which tray icons move into the fan.
 *
 * The fan is used once there are more than `threshold` icons. `keep` of them
 * stay in the bar (never more than threshold - 1), pinned and unmovable ones
 * first, then those nearest the system menu.
 *
 * @param {Array<{movable?: boolean, pinned?: boolean}>} items - the shown
 *     icons in bar order, left to right
 * @param {{enabled?: boolean, threshold?: number, keep?: number}} options
 * @returns {{active: boolean, hidden: number[]}} indices into `items`, in the
 *     order of the fan rows (nearest to the system menu first)
 */
export function planTrayFan(items, {enabled = true, threshold = 5, keep = 4} = {}) {
    const inactive = {active: false, hidden: []};
    const limit = Math.max(1, Math.trunc(threshold));
    if (!enabled || items.length <= limit)
        return inactive;

    const slots = Math.max(0, Math.min(Math.trunc(keep), limit - 1));
    const kept = new Set();
    items.forEach((item, i) => {
        if (item.pinned || item.movable === false)
            kept.add(i);
    });
    for (let i = items.length - 1; i >= 0 && kept.size < slots; i--)
        kept.add(i);

    const hidden = [];
    for (let i = items.length - 1; i >= 0; i--) {
        if (!kept.has(i))
            hidden.push(i);
    }
    // a button standing in for a single icon saves no room
    return hidden.length < 2 ? inactive : {active: true, hidden};
}

/**
 * Rows of the fan, arcing away from the fan button: downward from a bar at the
 * top of the monitor, upward from one at the bottom. A row is placed by the
 * centre of its icon; its label extends to `labelSide`. Rows that do not fit
 * in one arc continue in further arcs towards the middle of the screen. From
 * a panel on the left or right edge the arc starts beside the panel and bends
 * away from it.
 *
 * @param {object} params
 * @param {number} params.count
 * @param {{x: number, y: number, width: number, height: number}} params.anchor
 *     - the fan button, in stage coordinates
 * @param {{x: number, y: number, width: number, height: number}} params.monitor
 * @param {number} params.rowHeight
 * @param {number} params.iconBoxSize
 * @param {number} params.rowWidth - width of the widest row
 */
export function computeTrayFanLayout({count, anchor, monitor, rowHeight, iconBoxSize, rowWidth}) {
    const dirY = anchor.y + anchor.height / 2 < monitor.y + monitor.height / 2 ? 1 : -1;
    // a button in a side panel touches that edge and neither the top nor the
    // bottom; outwards is the way from it into the screen
    const atEnd = anchor.y < monitor.y + anchor.height ||
        anchor.y + anchor.height > monitor.y + monitor.height - anchor.height;
    let outwards = 0;
    if (!atEnd && anchor.x <= monitor.x + 1)
        outwards = 1;
    else if (!atEnd && anchor.x + anchor.width >= monitor.x + monitor.width - 1)
        outwards = -1;

    const centreX = anchor.x + anchor.width / 2;
    let labelSide = centreX - monitor.x > monitor.width / 2 ? 'left' : 'right';
    if (outwards)
        labelSide = outwards > 0 ? 'right' : 'left';
    // beside a side panel the rows begin level with the button, not past it
    const anchorY = (dirY > 0) !== !!outwards ? anchor.y + anchor.height : anchor.y;
    const empty = {dirY, labelSide, rows: []};
    if (!(count > 0))
        return empty;

    const half = iconBoxSize / 2;
    const minX = monitor.x + EDGE + half;
    const maxX = monitor.x + monitor.width - EDGE - half;

    // lean towards the near screen edge, as the taskbar fan does, unless the
    // button is too close to it for the arc to show
    const edgeDir = labelSide === 'left' ? 1 : -1;
    let anchorX = centreX;
    let curve = Math.min(MAX_CURVE, 16 + count * 10);
    let curveDir = edgeDir;
    if (outwards) {
        anchorX += outwards * (anchor.width / 2 + GAP + half);
        curveDir = outwards;
    } else {
        const room = edgeDir > 0 ? maxX - anchorX : anchorX - minX;
        if (room >= Math.min(curve, 40))
            curve = Math.min(curve, room);
        else
            curveDir = -edgeDir;
    }

    const avail = Math.max(1, (dirY > 0
        ? monitor.y + monitor.height - anchorY
        : anchorY - monitor.y) - GAP - EDGE);
    const capacity = Math.max(1, Math.floor(avail / (iconBoxSize + 4)));
    const perColumn = Math.ceil(count / Math.ceil(count / capacity));
    const step = Math.max(1, Math.min(rowHeight + 4, Math.floor(avail / perColumn)));

    const rows = [];
    for (let i = 0; i < count; i++) {
        const column = Math.floor(i / perColumn);
        const t = (i - column * perColumn + 0.5) / perColumn;
        const x = anchorX + curveDir * curve * Math.pow(t, 1.55) -
            edgeDir * column * (rowWidth + 16);
        const y = anchorY + dirY * (GAP + step * (i - column * perColumn + 0.5));
        rows.push({
            x: Math.round(Math.max(minX, Math.min(maxX, x))),
            y: Math.round(y),
            angle: -curveDir * dirY * MAX_ANGLE * Math.pow(t, 1.15),
            column,
        });
    }
    return {dirY, labelSide, rows};
}

/**
 * How much later one fan row lands than the one before: `step`, less when there
 * are so many rows that the last would land more than `total` after the first.
 */
export function staggerStep(count, step, total) {
    return count > 1 ? Math.min(step, total / (count - 1)) : 0;
}

// Titles apps put on their tray item that say nothing to a person.
const MACHINE_TITLE = /[_-]status[_-]icon|^chrome[_ ]status|^tray-icon tray app|main-tray$/i;

/**
 * The name of a fan row: the item's Title when it reads like a name, else the
 * app's name, else the cleaned up ID; the item's label (a percentage, a count)
 * follows it.
 *
 * @param {{title?: string, id?: string, appName?: string, label?: string}} item
 */
export function trayFanLabel({title = '', id = '', appName = '', label = ''} = {}) {
    const flat = value => String(value ?? '').replace(/\s+/g, ' ').trim();
    const cleaned = value => flat(value)
        .replace(/[_-]?status[_-]icon[_-]?\d*$/i, '')
        .replace(/_/g, ' ')
        .trim();
    const text = flat(title);
    const name = (text && !MACHINE_TITLE.test(text) ? text : '') ||
        flat(appName) || cleaned(title) || cleaned(id) || flat(id) || 'Tray icon';
    const extra = flat(label);
    return extra && extra !== name ? `${name} · ${extra}` : name;
}
