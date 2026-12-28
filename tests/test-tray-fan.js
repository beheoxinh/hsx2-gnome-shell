// Pure-function tests: which tray icons move into the fan, where its rows go
// and what they are called (headless-safe).
import GLib from 'gi://GLib';

import {
    computeTrayFanLayout,
    planTrayFan,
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

export default [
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
    }],
];
