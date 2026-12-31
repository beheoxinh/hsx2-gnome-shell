// Pure decisions behind the tray fan: which icons leave the bar, where the fan
// rows go and what each row is called. No imports, so tests can load it.

/** Space kept between a fan row and the monitor edge. */
const EDGE = 8;
/** Space between the fan button and the first row. */
const GAP = 6;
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

// ── notifications ───────────────────────────────────────────────────────

/** Icon pictures are sampled on a square of this side to find a badge. */
export const BADGE_GRID = 32;

const ALERT_NAME = /attention|unread|new[-_]?message/i;

/** True when an icon's name alone says it carries a notification. */
export function hasAlertName(name) {
    return ALERT_NAME.test(String(name ?? '').split('/').pop());
}

/**
 * True when the picture carries a notification badge: a solid red spot, a
 * small part of the icon, away from its centre (a red logo sits in the middle).
 *
 * @param {(x: number, y: number) => number[]} pixel - [r, g, b, a] of the
 *     picture
 * @param {number} width
 * @param {number} height
 */
export function hasRedBadge(pixel, width, height) {
    const size = BADGE_GRID;
    if (!(width > 0 && height > 0))
        return false;
    const red = new Uint8Array(size * size);
    for (let y = 0; y < size; y++) {
        const sourceY = Math.floor((y + 0.5) * height / size);
        for (let x = 0; x < size; x++) {
            const [r, g, b, a] = pixel(Math.floor((x + 0.5) * width / size), sourceY);
            red[y * size + x] = a >= 200 && r >= 160 && r - g >= 90 && r - b >= 70 ? 1 : 0;
        }
    }

    // each connected spot on its own
    for (let start = 0; start < red.length; start++) {
        if (!red[start])
            continue;
        red[start] = 0;
        const queue = [start];
        let minX = size, maxX = 0, minY = size, maxY = 0;
        for (let next = 0; next < queue.length; next++) {
            const at = queue[next];
            const x = at % size;
            const y = (at - x) / size;
            minX = Math.min(minX, x);
            maxX = Math.max(maxX, x);
            minY = Math.min(minY, y);
            maxY = Math.max(maxY, y);
            for (const [other, inside] of [[at - 1, x > 0], [at + 1, x < size - 1],
                [at - size, y > 0], [at + size, y < size - 1]]) {
                if (inside && red[other]) {
                    red[other] = 0;
                    queue.push(other);
                }
            }
        }
        const share = queue.length / red.length;
        const spotWidth = maxX - minX + 1;
        const spotHeight = maxY - minY + 1;
        const offCentre = Math.max(
            Math.abs((minX + maxX + 1) / 2 / size - 0.5),
            Math.abs((minY + maxY + 1) / 2 / size - 0.5));
        if (share >= 0.03 && share <= 0.4 && offCentre >= 0.15 &&
            spotWidth / spotHeight >= 0.7 && spotWidth / spotHeight <= 1.45 &&
            queue.length / (spotWidth * spotHeight) >= 0.55)
            return true;
    }
    return false;
}

// ── order ───────────────────────────────────────────────────────────────

/** `list` with the entry at `from` moved to `to`. */
export function moveItem(list, from, to) {
    const out = [...list];
    const [item] = out.splice(from, 1);
    out.splice(to, 0, item);
    return out;
}

/**
 * The bar order (left to right) the user arranged: indices into `keys`, the
 * icons as they stand now. Icons the saved order does not name stay first, in
 * their own order: they are the first to go into the fan.
 */
export function orderIndices(keys, saved) {
    const rank = new Map(saved.map((key, i) => [key, i]));
    return keys.map((key, i) => i).sort((a, b) =>
        (rank.get(keys[a]) ?? -1) - (rank.get(keys[b]) ?? -1) || a - b);
}

/**
 * The order to save: `current` (the running icons, left to right), with the
 * saved icons that are not running kept after the neighbour they followed.
 */
export function mergeOrder(current, saved, limit = 100) {
    const out = [...new Set(current)];
    let after = -1;
    for (const key of saved) {
        const at = out.indexOf(key);
        if (at >= 0)
            after = at;
        else
            out.splice(++after, 0, key);
    }
    return out.slice(-limit);
}

/**
 * Where the dragged icon goes in the bar order.
 *
 * @param {object} params
 * @param {Array<{movable?: boolean, pinned?: boolean}>} params.items - the
 *     icons in bar order, as planTrayFan() takes them
 * @param {object} params.options - planTrayFan() options
 * @param {number} params.from - index of the dragged icon
 * @param {'row'|'bar'|'button'} params.zone - dropped on a fan row, between
 *     the icons of the bar, or on the fan button
 * @param {number} [params.index] - 'row': the icon of that row; 'bar': the
 *     icon it goes before (items.length: after the last)
 * @returns {number} its new index
 */
export function dropIndex({items, options, from, zone, index = 0}) {
    const last = items.length - 1;
    const without = i => Math.max(0, Math.min(last, i > from ? i - 1 : i));
    if (zone === 'row')
        return index;

    const hiddenAt = to => {
        const plan = planTrayFan(moveItem(items, from, to), options);
        return plan.hidden.includes(to);
    };
    if (zone === 'button') {
        // the fan row nearest the system menu: the last hidden place
        for (let to = last; to >= 0; to--) {
            if (hiddenAt(to))
                return to;
        }
        return from;
    }
    // dropped in the bar it has to stay there
    let to = without(index);
    while (to < last && hiddenAt(to))
        to++;
    return to;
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
        // rows stay level: text drawn through a rotation comes out jagged
        rows.push({
            x: Math.round(Math.max(minX, Math.min(maxX, x))),
            y: Math.round(y),
            column,
        });
    }
    return {dirY, labelSide, rows};
}

/**
 * True when a stage point is over the fan button, over a visible row (with a
 * small margin so adjacent rows have no dead seam), or inside the bridge
 * corridor connecting the button to the first row.
 *
 * @param {object} params
 * @param {number} params.x
 * @param {number} params.y
 * @param {{x: number, y: number, width: number, height: number}|null} params.button
 * @param {Array<{x: number, y: number, width: number, height: number}>} params.rows
 * @param {number} [params.rowSlack=4]
 * @param {number} [params.bridgeSlack=10]
 */
export function isPointInTrayFan({x, y, button, rows, rowSlack = 4, bridgeSlack = 10}) {
    const inRect = (rect, sx = 0, sy = 0) =>
        Boolean(rect && rect.width > 0 && rect.height > 0 &&
            x >= rect.x - sx && x < rect.x + rect.width + sx &&
            y >= rect.y - sy && y < rect.y + rect.height + sy);

    if (inRect(button))
        return true;
    if (rows.some(row => inRect(row, rowSlack, rowSlack)))
        return true;

    // Bridge corridor strictly in the gap between the button and the first row,
    // so moving from "+N" into the first row keeps the fan open without catching
    // neighboring bar icons.
    const first = rows[0];
    if (!button || !first || !(button.width > 0 && button.height > 0) ||
        !(first.width > 0 && first.height > 0))
        return false;

    if (first.y >= button.y + button.height) {
        const left = Math.min(button.x, first.x) - bridgeSlack;
        const right = Math.max(button.x + button.width, first.x + first.width) + bridgeSlack;
        return x >= left && x < right && y >= button.y + button.height && y <= first.y;
    }
    if (first.y + first.height <= button.y) {
        const left = Math.min(button.x, first.x) - bridgeSlack;
        const right = Math.max(button.x + button.width, first.x + first.width) + bridgeSlack;
        return x >= left && x < right && y >= first.y + first.height && y <= button.y;
    }
    if (first.x >= button.x + button.width) {
        const top = Math.min(button.y, first.y) - bridgeSlack;
        const bottom = Math.max(button.y + button.height, first.y + first.height) + bridgeSlack;
        return x >= button.x + button.width && x <= first.x && y >= top && y < bottom;
    }
    if (first.x + first.width <= button.x) {
        const top = Math.min(button.y, first.y) - bridgeSlack;
        const bottom = Math.max(button.y + button.height, first.y + first.height) + bridgeSlack;
        return x >= first.x + first.width && x <= button.x && y >= top && y < bottom;
    }
    return false;
}

/**
 * The size of the icons in the fan: the one chosen for it, or else (0) the size
 * of the tray icons in the bar. The whole row takes the click, so a small icon
 * is no harder to hit.
 *
 * @param {number} chosen
 * @param {number} barSize - size of the icons in the bar, 0 for the default
 */
export function fanIconSize(chosen, barSize) {
    if (chosen > 0)
        return chosen;
    return barSize > 0 ? barSize : 16;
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
 * The name of a fan row: the name the user gave it, else the item's Title when
 * it reads like a name, else the app's name, else the cleaned up ID; the item's
 * label (a percentage, a count) follows it.
 *
 * @param {{customName?: string, title?: string, id?: string, appName?: string,
 *     label?: string}} item
 */
export function trayFanLabel({customName = '', title = '', id = '', appName = '', label = ''} = {}) {
    const flat = value => String(value ?? '').replace(/\s+/g, ' ').trim();
    const cleaned = value => flat(value)
        .replace(/[_-]?status[_-]icon[_-]?\d*$/i, '')
        .replace(/_/g, ' ')
        .trim();
    const text = flat(title);
    const name = flat(customName) || (text && !MACHINE_TITLE.test(text) ? text : '') ||
        flat(appName) || cleaned(title) || cleaned(id) || flat(id) || 'Tray icon';
    const extra = flat(label);
    return extra && extra !== name ? `${name} · ${extra}` : name;
}
