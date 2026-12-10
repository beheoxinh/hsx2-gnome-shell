// Frame probe: pure helpers (histogram percentiles, top-N, buckets, request and
// result parsing). No shell, no GTK: runs under plain gjs.
import {LIMITS, Histogram, TopN, vblankBucketIndex, stallBucketIndex, parseRequest, parseResults, pushResult}
    from '../modules/alienware-gnome-customizer-manager@hsx2coder/subsystems/frame-probe/stats.js';

function assert(cond, msg) {
    if (!cond)
        throw new Error(msg);
}

function eq(a, b, msg) {
    if (JSON.stringify(a) !== JSON.stringify(b))
        throw new Error(`${msg}: ${JSON.stringify(a)} !== ${JSON.stringify(b)}`);
}

const NOW = 1765350000000;

export default [
    ['histogram percentiles within 0.1 ms of exact', () => {
        const h = new Histogram();
        const raw = [];
        let x = 12345;
        for (let i = 0; i < 5000; i++) {
            x = (x * 1103515245 + 12345) % 2147483648;
            const us = 200 + (x % 30000);
            raw.push(us);
            h.add(us);
        }
        raw.sort((a, b) => a - b);
        for (const p of [50, 95, 99]) {
            const exact = raw[Math.ceil(p / 100 * raw.length) - 1] / 1000;
            assert(Math.abs(h.percentileMs(p) - exact) <= 0.1, `p${p} ${h.percentileMs(p)} vs ${exact}`);
        }
        eq(h.maxMs, raw.at(-1) / 1000, 'max exact');
        eq(h.count, 5000, 'count');
    }],
    ['histogram overflow reports exact max', () => {
        const h = new Histogram();
        h.add(1000);
        h.add(80000);
        eq(h.maxMs, 80, 'max');
        eq(h.percentileMs(99), 80, 'p99 in overflow');
    }],
    ['vblank buckets', () => eq([1, 2, 3, 4, 5, 8, 9, 16, 17, 400, 0].map(vblankBucketIndex),
        [0, 1, 2, 3, 4, 4, 5, 5, 6, 6, 0], 'k')],
    ['stall buckets', () => eq([7.9, 8, 15.9, 16, 33, 49, 50, 99, 100, 200, 5000].map(stallBucketIndex),
        [-1, 0, 0, 1, 2, 2, 3, 3, 4, 5, 5], 'ms')],
    ['top-N keeps the largest in order', () => {
        const t = new TopN(10, 2);
        for (let i = 1; i <= 100; i++) {
            const r = t.claim(i);
            if (r >= 0)
                t.rows[r * 2] = i;
        }
        eq(t.order().map(r => t.rows[r * 2]), [100, 99, 98, 97, 96, 95, 94, 93, 92, 91], 'top');
        eq(t.claim(5), -1, 'too small');
    }],
    ['request start is clamped', () => {
        eq(parseRequest(JSON.stringify({id: NOW, seconds: 5, note: 'x'.repeat(100)}), NOW),
            {kind: 'start', id: NOW, seconds: 10, note: 'x'.repeat(80)}, 'low');
        eq(parseRequest(JSON.stringify({id: NOW, seconds: 999}), NOW),
            {kind: 'start', id: NOW, seconds: 300, note: ''}, 'high');
    }],
    ['request stop', () => eq(parseRequest(JSON.stringify({id: NOW, stop: true}), NOW),
        {kind: 'stop', id: NOW}, 'stop')],
    ['request ignored: empty, malformed, stale', () => {
        eq(parseRequest('', NOW).reason, 'empty', 'empty');
        eq(parseRequest('{', NOW).reason, 'malformed', 'json');
        eq(parseRequest(JSON.stringify({id: NOW, seconds: 'a'}), NOW).reason, 'malformed', 'seconds');
        eq(parseRequest(JSON.stringify({id: NOW - 30001, seconds: 60}), NOW).reason, 'stale', 'old');
        eq(parseRequest(JSON.stringify({id: NOW + 30001, seconds: 60}), NOW).reason, 'stale', 'future');
    }],
    ['results: malformed key and bad entries dropped', () => {
        eq(parseResults('nope'), [], 'json');
        eq(parseResults('{}'), [], 'object');
        eq(parseResults(JSON.stringify([{v: 1, id: 1, monitors: [], stalls: {}}, 3, null, {v: 2}, 'x'])).length, 1, 'entries');
    }],
    ['results: a v1 record without id, monitors or stalls is dropped', () => {
        const full = {v: 1, id: 1, monitors: [], stalls: {}};
        const list = [full, {v: 1, id: 2}, {v: 1, monitors: [], stalls: {}}, {v: 1, id: 'x', monitors: [], stalls: {}},
            {v: 1, id: 4, monitors: {}, stalls: {}}, {v: 1, id: 5, monitors: [], stalls: 'x'}, {v: 1, id: 6, monitors: [], stalls: []}];
        eq(parseResults(JSON.stringify(list)).map(r => r.id), [1], 'only the full record');
    }],
    ['results: newest first, keep 5', () => {
        let l = [];
        for (let i = 1; i <= 7; i++)
            l = pushResult(l, {v: 1, id: i});
        eq(l.map(r => r.id), [7, 6, 5, 4, 3], 'order');
        eq(LIMITS.keepResults, 5, 'limit');
    }],
];
