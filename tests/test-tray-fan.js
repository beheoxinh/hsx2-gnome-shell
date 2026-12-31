// Pure-function tests: which tray icons move into the fan, where its rows go
// and what they are called (headless-safe).
import GLib from 'gi://GLib';

import {
    computeTrayFanLayout,
    dropIndex,
    hasAlertName,
    hasRedBadge,
    isPointInTrayFan,
    mergeOrder,
    moveItem,
    orderIndices,
    planTrayFan,
    fanIconSize,
    staggerStep,
    trayFanLabel,
} from '../modules/alienware-topbar@hsx2coder/subsystems/appindicator/trayFanLogic.js';

const fail = msg => {
    throw new Error(msg);
};
const same = (a, b, msg) => {
    if (JSON.stringify(a) !== JSON.stringify(b))
        fail(`${msg}: ${JSON.stringify(a)} !== ${JSON.stringify(b)}`);
};

const icons = (n, extra = {}) =>
    Array.from({length: n}, (_, i) => ({movable: true, pinned: false, ...extra[i]}));

const MONITOR = {x: 0, y: 0, width: 1920, height: 1080};
const TOP_RIGHT = {x: 1700, y: 0, width: 36, height: 32};
const layout = (count, over = {}) => computeTrayFanLayout({
    count,
    anchor: TOP_RIGHT,
    monitor: MONITOR,
    rowHeight: 40,
    iconBoxSize: 36,
    rowWidth: 240,
    ...over,
});

// a picture: `spots` are discs ([cx, cy, radius, colour] in icon fractions)
// drawn over a white rounded blob on a clear background
const picture = (spots, size = 64) => (x, y) => {
    const u = (x + 0.5) / size;
    const v = (y + 0.5) / size;
    for (const [cx, cy, r, colour] of spots) {
        if (Math.hypot(u - cx, v - cy) <= r)
            return [...colour, 255];
    }
    return Math.hypot(u - 0.5, v - 0.5) <= 0.45 ? [240, 240, 240, 255] : [0, 0, 0, 0];
};
const RED = [220, 31, 31];
const badged = spots => hasRedBadge(picture(spots), 64, 64);

const plain = (n, extra) => ({items: icons(n, extra), options: {}});

export default [
    ['a red spot off the centre is a notification', () => {
        same(badged([[0.72, 0.28, 0.25, RED]]), true, 'big dot top right');
        same(badged([[0.8, 0.8, 0.13, RED]]), true, 'small dot bottom right');
        same(badged([]), false, 'no dot');
        same(badged([[0.5, 0.5, 0.25, RED]]), false, 'a red logo in the middle');
        same(badged([[0.5, 0.5, 0.45, RED]]), false, 'a red icon');
        same(badged([[0.72, 0.28, 0.25, [40, 160, 60]]]), false, 'a green dot');
        same(badged([[0.72, 0.28, 0.25, [230, 150, 40]]]), false, 'an orange dot');
        same(badged([[0.8, 0.2, 0.05, RED]]), false, 'a speck');
        same(hasRedBadge(() => [220, 30, 30, 90], 64, 64), false, 'see-through red');
        same(hasRedBadge(picture([]), 0, 0), false, 'no picture');
    }],
    ['a red stripe is not a badge', () => {
        const stripe = (x, y) => y < 8 ? [...RED, 255] : [240, 240, 240, 255];
        same(hasRedBadge(stripe, 64, 64), false, 'stripe');
    }],
    ['some icon names say it', () => {
        for (const name of ['mail-unread', 'indicator-messages-new-message', 'app-attention-symbolic'])
            same(hasAlertName(name), true, name);
        for (const name of ['status_icon_8', 'mail-read', '/tmp/unread/app.png', undefined])
            same(hasAlertName(name), false, String(name));
    }],
    ['the saved order applies, unknown icons stay first', () => {
        same(orderIndices(['a', 'b', 'c'], []), [0, 1, 2], 'nothing saved');
        same(orderIndices(['a', 'b', 'c'], ['c', 'a']), [1, 2, 0], 'b is new');
        same(orderIndices(['a', 'b'], ['b', 'gone', 'a']), [1, 0], 'one not running');
    }],
    ['saving keeps the place of an app that is not running', () => {
        same(mergeOrder(['c', 'a'], ['a', 'x', 'c']), ['c', 'a', 'x'], 'x after a');
        same(mergeOrder(['b', 'a'], ['x', 'a']), ['x', 'b', 'a'], 'x was leftmost');
        same(mergeOrder(['a', 'a', 'b'], []), ['a', 'b'], 'no duplicates');
        same(mergeOrder(['a', 'b', 'c'], [], 2), ['b', 'c'], 'capped');
    }],
    ['moving an icon', () => {
        same(moveItem([1, 2, 3, 4], 0, 2), [2, 3, 1, 4], 'right');
        same(moveItem([1, 2, 3, 4], 3, 0), [4, 1, 2, 3], 'left');
    }],
    // nine icons: 0-4 are in the fan, 5-8 in the bar
    ['a drop on a row takes its place', () => {
        same(dropIndex({...plain(9), from: 7, zone: 'row', index: 2}), 2, 'bar to fan');
        same(dropIndex({...plain(9), from: 0, zone: 'row', index: 4}), 4, 'within the fan');
    }],
    ['a drop in the bar stays in the bar', () => {
        same(dropIndex({...plain(9), from: 1, zone: 'bar', index: 7}), 6, 'between two');
        same(dropIndex({...plain(9), from: 1, zone: 'bar', index: 9}), 8, 'after the last');
        same(dropIndex({...plain(9), from: 8, zone: 'bar', index: 5}), 5, 'within the bar');
        same(dropIndex({...plain(9), from: 1, zone: 'bar', index: 0}), 5, 'left of the kept ones');
    }],
    ['a drop on itself changes nothing', () => {
        same(dropIndex({...plain(9), from: 6, zone: 'bar', index: 7}), 6, 'before its neighbour');
        same(dropIndex({...plain(9), from: 8, zone: 'bar', index: 9}), 8, 'after itself');
    }],
    ['a drop on the button goes into the fan', () => {
        same(dropIndex({...plain(9), from: 7, zone: 'button'}), 4, 'last hidden place');
        same(dropIndex({...plain(4), from: 2, zone: 'button'}), 2, 'no fan: unchanged');
    }],
    ['the fan starts only above the threshold', () => {
        same(planTrayFan(icons(5)).active, false, 'five icons');
        same(planTrayFan(icons(6)), {active: true, hidden: [1, 0]}, 'six icons');
    }],
    ['the icons nearest the system menu stay', () => {
        same(planTrayFan(icons(9)).hidden, [4, 3, 2, 1, 0], 'hidden');
    }],
    ['the bar never keeps as many as the threshold', () => {
        const plan = planTrayFan(icons(4), {threshold: 3, keep: 10});
        same(plan.hidden, [1, 0], 'keep capped at two');
        same(planTrayFan(icons(3), {threshold: 1, keep: 4}).hidden, [2, 1, 0], 'all');
    }],
    ['pinned and legacy icons always stay', () => {
        const plan = planTrayFan(icons(8, {0: {pinned: true}, 1: {movable: false}}));
        same(plan.hidden, [5, 4, 3, 2], 'hidden');
        const all = planTrayFan(icons(7, {0: {pinned: true}, 1: {pinned: true},
            2: {pinned: true}, 3: {pinned: true}, 4: {pinned: true}}));
        same(all.hidden, [6, 5], 'more pinned than slots');
    }],
    ['a button for one icon is not worth it', () => {
        const plan = planTrayFan(icons(6, Object.fromEntries(
            [0, 1, 2, 3, 4].map(i => [i, {pinned: true}]))));
        same(plan.active, false, 'one hidden');
    }],
    ['switched off', () => {
        same(planTrayFan(icons(20), {enabled: false}).active, false, 'disabled');
    }],
    ['rows go down from a top bar, labels toward the screen', () => {
        const {dirY, labelSide, rows} = layout(6);
        same([dirY, labelSide], [1, 'left'], 'direction');
        for (let i = 1; i < rows.length; i++) {
            if (!(rows[i].y >= rows[i - 1].y + 36))
                fail(`row ${i} overlaps the one above`);
            if (!(rows[i].x >= rows[i - 1].x))
                fail('arc does not lean to the edge');
        }
        if (!(rows[0].y > TOP_RIGHT.y + TOP_RIGHT.height))
            fail('first row under the bar');
    }],
    ['rows go up from a bottom bar', () => {
        const {dirY, rows} = layout(4, {anchor: {x: 1700, y: 1040, width: 36, height: 40}});
        same(dirY, -1, 'direction');
        if (!(rows[0].y < 1040 && rows[3].y < rows[0].y))
            fail('not upward');
    }],
    ['against the edge the arc bends inwards and stays on screen', () => {
        const {rows} = layout(8, {anchor: {x: 1884, y: 0, width: 36, height: 32}});
        if (!(rows[7].x < rows[0].x))
            fail('did not bend away from the edge');
        for (const row of rows) {
            if (row.x + 18 > 1920 || row.x - 18 < 0)
                fail(`off screen at ${row.x}`);
        }
    }],
    ['a left-hand tray mirrors the fan', () => {
        const {labelSide, rows} = layout(5, {anchor: {x: 200, y: 0, width: 36, height: 32}});
        same(labelSide, 'right', 'labels');
        if (!(rows[4].x < rows[0].x))
            fail('leans to the left edge');
    }],
    ['from a side panel the rows stay clear of it', () => {
        for (const [x, side] of [[0, 'right'], [1872, 'left']]) {
            const anchor = {x, y: 786, width: 48, height: 36};
            const {labelSide, dirY, rows} = layout(6, {anchor});
            same([labelSide, dirY], [side, -1], 'direction');
            for (const row of rows) {
                if (side === 'right' ? row.x - 18 < 48 : row.x + 18 > 1872)
                    fail(`over the panel at ${row.x}`);
                if (row.y > 822)
                    fail(`below the button at ${row.y}`);
            }
        }
    }],
    ['more rows than fit make a second arc', () => {
        const {rows} = layout(30, {monitor: {x: 0, y: 0, width: 1920, height: 720},
            anchor: TOP_RIGHT});
        same(new Set(rows.map(r => r.column)).size, 2, 'columns');
        for (const row of rows) {
            if (row.y + 18 > 720 || row.y < 32)
                fail(`row outside the screen at ${row.y}`);
        }
        const first = rows.find(r => r.column === 1);
        if (!(first.x < rows[0].x - 200))
            fail('second arc not beside the first');
    }],
    ['a second monitor keeps its own coordinates', () => {
        const {rows, labelSide} = layout(5, {
            monitor: {x: 1920, y: 200, width: 1280, height: 720},
            anchor: {x: 3000, y: 200, width: 36, height: 32},
        });
        same(labelSide, 'left', 'labels');
        for (const row of rows) {
            if (row.x < 1920 || row.x > 3200 || row.y < 232 || row.y > 920)
                fail('outside the monitor');
        }
    }],
    ['no rows', () => {
        same(layout(0).rows, [], 'rows');
    }],
    ['the fan icons follow the size of the bar icons', () => {
        same(fanIconSize(0, 14), 14, 'as in the bar');
        same(fanIconSize(0, 0), 16, 'bar size left at its default');
        same(fanIconSize(32, 14), 32, 'a chosen size stays');
    }],
    ['the stagger of many rows stays short', () => {
        same(staggerStep(1, 18, 90), 0, 'one row');
        same(staggerStep(6, 18, 90), 18, 'few rows keep the step');
        same(staggerStep(16, 18, 90), 6, 'many rows share the total');
    }],
    ['no delayed ease in the tray fan: cancelled, it would keep its handlers', () => {
        const [, bytes] = GLib.file_get_contents(`${GLib.get_current_dir()}/modules/` +
            'alienware-topbar@hsx2coder/subsystems/appindicator/trayFan.js');
        const code = new TextDecoder().decode(bytes).replace(/\/\/.*$/gm, '');
        same(/\bdelay:/.test(code), false, 'delay');
    }],
    ['the tray fan button does not open settings on right-click', () => {
        const [, bytes] = GLib.file_get_contents(`${GLib.get_current_dir()}/modules/` +
            'alienware-topbar@hsx2coder/subsystems/appindicator/trayFan.js');
        const code = new TextDecoder().decode(bytes);
        same(/openPreferences|openTraySettings/.test(code), false, 'no quick settings');
    }],
    ['hover zone covers button, rows, row seams and bridge without catching neighboring icons', () => {
        const button = {x: 1700, y: 0, width: 36, height: 32};
        const rows = [
            {x: 1550, y: 38, width: 190, height: 36},
            {x: 1554, y: 78, width: 190, height: 36},
        ];
        same(isPointInTrayFan({x: 1710, y: 16, button, rows}), true, 'on button');
        same(isPointInTrayFan({x: 1742, y: 16, button, rows}), false, 'next icon right in bar');
        same(isPointInTrayFan({x: 1660, y: 16, button, rows}), false, 'empty bar left of button');
        same(isPointInTrayFan({x: 1710, y: 35, button, rows}), true, 'bridge below button');
        same(isPointInTrayFan({x: 1600, y: 35, button, rows}), true, 'diagonal bridge toward label');
        same(isPointInTrayFan({x: 1600, y: 50, button, rows}), true, 'on row 0');
        same(isPointInTrayFan({x: 1600, y: 76, button, rows}), true, '4px seam between rows');
        same(isPointInTrayFan({x: 1500, y: 50, button, rows}), false, 'outside left of fan');
        same(isPointInTrayFan({x: 1600, y: 130, button, rows}), false, 'below fan');

        // Bottom bar bridge
        const bottomBtn = {x: 1700, y: 1040, width: 36, height: 40};
        const bottomRows = [{x: 1550, y: 998, width: 190, height: 36}];
        same(isPointInTrayFan({x: 1710, y: 1037, button: bottomBtn, rows: bottomRows}), true, 'bottom bridge');
        same(isPointInTrayFan({x: 1742, y: 1055, button: bottomBtn, rows: bottomRows}), false, 'bottom neighbor');

        // Side panel bridge
        const rightBtn = {x: 1872, y: 786, width: 48, height: 36};
        const rightRows = [{x: 1676, y: 786, width: 190, height: 36}];
        same(isPointInTrayFan({x: 1869, y: 800, button: rightBtn, rows: rightRows}), true, 'right panel bridge');
        same(isPointInTrayFan({x: 1890, y: 760, button: rightBtn, rows: rightRows}), false, 'right panel neighbor');
    }],
    ['a row is named for a person', () => {
        same(trayFanLabel({title: 'Telegram', id: 'TelegramDesktop'}), 'Telegram', 'title');
        same(trayFanLabel({title: '', id: 'Antigravity_status_icon_1'}), 'Antigravity', 'id');
        same(trayFanLabel({title: 'chrome_status_icon_1', id: 'chrome_status_icon_1',
            appName: 'Slack'}), 'Slack', 'app name');
        same(trayFanLabel({title: '', id: 'tray-icon tray app main-tray', appName: 'Dock'}),
            'Dock', 'tauri');
        same(trayFanLabel({title: 'Battery', label: '42%'}), 'Battery · 42%', 'label');
        same(trayFanLabel({title: 'Two\n lines'}), 'Two lines', 'whitespace');
        same(trayFanLabel({}), 'Tray icon', 'nothing');
        same(trayFanLabel({customName: 'Work chat', title: 'Telegram', label: '3'}),
            'Work chat · 3', 'custom name');
    }],
];
