// Frame probe recorder: frame timing per view and main-loop stalls, driven by
// a fake stage, fake event sources, a fake clock and fake timers.
//
// Frame timing basis: Clutter.Frame deadline and presentation time cannot be
// read from JS on Shell 50 (un-annotated IN pointers), so "late" means a frame
// whose main-thread time is over the refresh budget 1e6 / refreshHz, and
// vblank gaps follow the after-paint cadence of the same view.
import GLib from 'gi://GLib';

import {FrameRecorder, liveHandles, readProcSelfTicks, clockTicksFromAuxv, clockTicksPerSec}
    from '../modules/alienware-gnome-customizer-manager@hsx2coder/subsystems/frame-probe/recorder.js';

function assert(cond, msg) {
    if (!cond)
        throw new Error(msg);
}

function eq(a, b, msg) {
    if (JSON.stringify(a) !== JSON.stringify(b))
        throw new Error(`${msg}: ${JSON.stringify(a)} !== ${JSON.stringify(b)}`);
}

/** stage or event source: connect/connect_after/disconnect like GObject */
class Fake {
    #h = new Map();
    #n = 0;
    connect(sig, fn) {
        this.#h.set(++this.#n, [sig, fn]);
        return this.#n;
    }

    connect_after(sig, fn) {
        return this.connect(sig, fn);
    }

    disconnect(id) {
        this.#h.delete(id);
    }

    emit(sig, ...a) {
        for (const [s, fn] of [...this.#h.values()]) {
            if (s === sig)
                fn(this, ...a);
        }
    }

    get size() {
        return this.#h.size;
    }
}

function fakeTimers() {
    const live = new Map();
    let n = 0;
    return {
        live,
        add(ms, fn) {
            live.set(++n, {ms, fn});
            return n;
        },
        remove(id) {
            live.delete(id);
        },
        fire(id) {
            const t = live.get(id);
            if (t && !t.fn())
                live.delete(id);
        },
    };
}

const I = 16667; // 60 Hz interval, µs
const P = 2e9;
const FRAME = {get_count: () => 0};
// a view; `hz` is what describeView reports for it
const view = (c, hz = 60) => ({c, hz});

function setup(over = {}) {
    const clock = {t: 1e9}, cpu = {ticks: 0}, stage = new Fake(), overview = new Fake(), layout = new Fake();
    const timers = fakeTimers(), errors = [];
    const rec = new FrameRecorder({
        stage, timers,
        now: () => clock.t,
        readCpuTicks: () => cpu.ticks,
        describeView: v => ({connector: v.c, name: v.c, refreshHz: v.hz, scale: 1}),
        events: [
            {name: 'overview-showing', group: 'overview', target: overview, signal: 'showing'},
            {name: 'monitors', group: 'monitors', target: layout, signal: 'monitors-changed'},
        ],
        onError: e => errors.push(e),
        ...over,
    });
    // one frame: before-update at `start`, then the update/prepare/paint phases in µs
    const paint = (v, start, [u, p, d] = [500, 100, 400]) => {
        clock.t = start;
        stage.emit('before-update', v, FRAME);
        clock.t += u;
        stage.emit('prepare-frame', v, FRAME);
        clock.t += p;
        stage.emit('before-paint', v, FRAME);
        clock.t += d;
        stage.emit('after-paint', v, FRAME);
    };
    return {clock, cpu, stage, overview, layout, timers, errors, rec, paint};
}

export default [
    ['cpu percentiles, worst phases, late against the refresh budget', () => {
        const {rec, paint} = setup();
        rec.start({seconds: 60});
        const v = view('DP-1');
        for (let i = 0; i < 60; i++)
            paint(v, P + i * I);
        paint(v, P + 60 * I, [18500, 400, 4000]);
        const b = rec.stop('time');
        eq(b.lateBasis, 'budget', 'basis');
        const m = b.monitors[0];
        eq(m.frames, 61, 'frames');
        eq(m.cpuMs.max, 22.9, 'max');
        assert(Math.abs(m.cpuMs.p50 - 1) <= 0.1 + 1e-9, `p50 ${m.cpuMs.p50}`);
        const w = m.worst[0];
        eq([w.cpuMs, w.updateMs, w.prepareMs, w.paintMs, w.lateMs], [22.9, 18.5, 0.4, 4, 6.2], 'worst phases');
        eq(m.late.count, 1, 'late count');
        eq(m.late.sumMs, 6.2, 'late sum');
        eq(m.late.pct, 1.64, 'late pct');
    }],
    ['vblank gaps bucketed by refresh interval', () => {
        const {rec, paint} = setup();
        rec.start({seconds: 60});
        const v = view('DP-1');
        // 1 ms frames whose after-paint lands on P + n·I
        for (const n of [0, 1, 2, 4, 7, 17, 34])
            paint(v, P + n * I - 1000);
        eq(rec.stop('time').monitors[0].vblankGaps,
            {'1': 2, '2': 1, '3': 1, '4': 0, '5-8': 0, '9-16': 1, '17+': 1}, 'gaps');
    }],
    ['frame without timing', () => {
        const {rec, paint} = setup();
        rec.start({seconds: 60});
        const v = view('Virtual-1', 0);
        paint(v, P, [30000, 100, 400]);
        paint(v, P + 5 * I);
        const m = rec.stop('time').monitors[0];
        eq(m.frames, 2, 'frames');
        eq(m.noTiming, 2, 'noTiming');
        eq(m.late.count, 0, 'late');
        eq(m.late.pct, 0, 'pct');
        eq(Object.values(m.vblankGaps).reduce((a, b) => a + b, 0), 0, 'gaps');
        assert([...Object.values(m.cpuMs), ...Object.values(m.late), m.worst[0].lateMs].every(Number.isFinite), 'finite');
    }],
    ['skipped paint drops the pending frame', () => {
        const {rec, stage, clock, paint} = setup();
        rec.start({seconds: 60});
        const v = view('DP-1');
        clock.t = P;
        stage.emit('before-update', v, FRAME);
        clock.t += 1000;
        stage.emit('skipped-paint', v, FRAME);
        paint(v, P + 40000);
        const m = rec.stop('time').monitors[0];
        eq(m.skipped, 1, 'skipped');
        eq(m.frames, 1, 'frames');
        eq(m.cpuMs.max, 1, 'cpu of the painted frame only');
    }],
    ['views appear mid-run, ninth view dropped', () => {
        const {rec, paint, errors} = setup();
        rec.start({seconds: 60});
        for (let i = 0; i < 7; i++)
            paint(view(`V${i}`), P + i * 1e5);
        const late = P + 3e6;
        paint(view('V7'), late);
        const ninth = view('V8');
        paint(ninth, late + 1e5);
        paint(ninth, late + 2e5);
        const b = rec.stop('time');
        eq(b.monitors.length, 8, 'slots');
        eq(b.monitors[7].connector, 'V7', 'mid-run view has a slot');
        eq(b.viewsDropped, 1, 'dropped views');
        eq(errors.length, 0, 'no error');
    }],
    ['monitors-changed rebuilds the views: each monitor keeps its row', () => {
        const {rec, paint, layout, errors} = setup();
        rec.start({seconds: 60});
        // every rebuild makes new view objects for the same connectors
        for (let round = 0; round < 4; round++) {
            if (round > 0)
                layout.emit('monitors-changed');
            for (const [i, c] of ['eDP-1', 'DP-1', 'HDMI-A-1'].entries())
                paint(view(c), P + round * 1e6 + i * 1e5);
        }
        const b = rec.stop('time');
        eq(b.monitors.map(m => [m.connector, m.frames]), [['eDP-1', 4], ['DP-1', 4], ['HDMI-A-1', 4]], 'one row each');
        eq(b.viewsDropped, 0, 'no view dropped');
        eq(errors.length, 0, 'no error');
    }],
    ['a frame left open by a rebuilt view does not run into the new one', () => {
        const {rec, paint, stage, clock, layout} = setup();
        rec.start({seconds: 60});
        const old = view('DP-1');
        paint(old, P);
        clock.t = P + 1e6;
        stage.emit('before-update', old, FRAME);
        layout.emit('monitors-changed');
        clock.t = P + 3e6;
        const fresh = view('DP-1');
        stage.emit('after-paint', fresh, FRAME);
        paint(fresh, P + 3e6 + I);
        const m = rec.stop('time').monitors;
        eq(m.length, 1, 'one row');
        eq(m[0].frames, 2, 'only whole frames');
        eq(m[0].cpuMs.max, 1, 'no 2 s frame');
        eq(Object.values(m[0].vblankGaps).reduce((a, n) => a + n, 0), 0, 'no gap across the rebuild');
    }],
    ['a monitor back at another refresh rate gets its own row', () => {
        const {rec, paint, layout} = setup();
        rec.start({seconds: 60});
        paint(view('DP-1', 240), P);
        layout.emit('monitors-changed');
        paint(view('DP-1', 60), P + 1e6);
        eq(rec.stop('time').monitors.map(m => [m.connector, m.refreshHz]), [['DP-1', 240], ['DP-1', 60]], 'rows');
    }],
    ['two live views of one connector (mirroring) are never merged', () => {
        const {rec, paint, layout} = setup();
        rec.start({seconds: 60});
        const a = view('DP-1'), b = view('DP-1');
        paint(a, P);
        paint(b, P + 2000);
        // a monitors-changed that keeps the views: both still paint
        layout.emit('monitors-changed');
        paint(a, P + I);
        paint(b, P + I + 2000);
        const c = view('DP-1');
        paint(c, P + 2 * I);
        eq(rec.stop('time').monitors.map(m => m.frames), [2, 2, 1], 'one row per live view');
    }],
    ['main-loop stalls from the 4 ms timer', () => {
        const {rec, timers, clock} = setup();
        clock.t = P;
        rec.start({seconds: 60});
        const [id] = [...timers.live.keys()];
        eq(timers.live.get(id).ms, 4, 'period');
        for (let i = 0; i < 10; i++) {
            clock.t += 4000;
            timers.fire(id);
        }
        clock.t += 64000;
        timers.fire(id);
        clock.t += 13000;
        timers.fire(id);
        const s = rec.stop('time').stalls;
        eq([s['8'], s['16'], s['33'], s['50'], s['100'], s['200']], [1, 0, 0, 1, 0, 0], 'buckets');
        eq(s.maxMs, 60, 'max');
        eq(s.totalMs, 69, 'total');
        eq(s.worst[0].ms, 60, 'worst');
    }],
    ['nearest event within 500 ms', () => {
        const {rec, paint, clock, overview} = setup();
        rec.start({seconds: 60});
        const v = view('DP-1');
        clock.t = P;
        overview.emit('showing');
        paint(v, P + 300000 - 14000, [9800, 400, 3800]);
        paint(v, P + 900000 - 20000, [15000, 1000, 4000]);
        const b = rec.stop('time');
        eq(b.monitors[0].worst.map(w => [w.cpuMs, w.event]), [[20, null], [14, 'overview-showing']], 'events');
        eq(b.events, {overview: 1, workspace: 0, windowCreated: 0, focus: 0, monitors: 0}, 'counts');
    }],
    ['stop releases everything, second stop is null', () => {
        const {rec, stage, overview, timers} = setup();
        eq(liveHandles(), 0, 'before start');
        rec.start({seconds: 60});
        eq([stage.size, overview.size, timers.live.size], [5, 1, 1], 'connected');
        assert(liveHandles() > 0, 'live while recording');
        assert(rec.recording, 'recording');
        const b = rec.stop('user');
        eq(b.stoppedBy, 'user', 'stoppedBy');
        eq([stage.size, overview.size, timers.live.size, liveHandles()], [0, 0, 0, 0], 'released');
        eq(rec.recording, false, 'not recording');
        eq(rec.stop('user'), null, 'second stop');
    }],
    ['start that fails midway releases what it connected', () => {
        const {rec, stage, overview, timers} = setup();
        const connect = stage.connect.bind(stage);
        stage.connect = (sig, fn) => {
            if (sig === 'before-paint')
                throw new Error('no such signal');
            return connect(sig, fn);
        };
        let threw = false;
        try {
            rec.start({seconds: 60});
        } catch {
            threw = true;
        }
        assert(threw, 'start throws');
        eq([stage.size, overview.size, timers.live.size, liveHandles()], [0, 0, 0, 0], 'released');
        eq(rec.recording, false, 'not recording');
    }],
    ['handler error reports once and stops', () => {
        let body = null;
        const errs = [];
        const ctx = setup({
            describeView: () => {
                throw new Error('no layout');
            },
            onError: e => {
                errs.push(e);
                body = ctx.rec.stop('error');
            },
        });
        ctx.rec.start({seconds: 60});
        ctx.paint(view('A'), P);
        ctx.paint(view('B'), P + 20000);
        eq(errs.length, 1, 'one error');
        eq(body.stoppedBy, 'error', 'stoppedBy');
        assert(String(body.error).includes('no layout'), `error ${body.error}`);
        eq(liveHandles(), 0, 'released');
        eq(ctx.rec.recording, false, 'not recording');
    }],
    ['a handler that throws reports once and never throws into the shell', () => {
        const cases = {
            event: c => c.overview.emit('showing'),
            frame: c => c.stage.emit('before-update', view('DP-1'), FRAME),
            tick: c => c.timers.fire([...c.timers.live.keys()][0]),
        };
        for (const [name, fire] of Object.entries(cases)) {
            const boom = {on: false};
            const ctx = setup({
                now: () => {
                    if (boom.on)
                        throw new Error('clock gone');
                    return ctx.clock.t;
                },
            });
            ctx.rec.start({seconds: 60});
            boom.on = true;
            let escaped = null;
            try {
                fire(ctx);
            } catch (e) {
                escaped = e;
            }
            eq([name, String(escaped)], [name, 'null'], 'nothing thrown to the emitter');
            eq([name, ctx.errors.length], [name, 1], 'reported once');
            boom.on = false;
            const b = ctx.rec.stop('error');
            assert(String(b.error).includes('clock gone'), `${name}: error ${b.error}`);
            eq([name, liveHandles()], [name, 0], 'released');
        }
    }],
    ['shell cpu from proc ticks', () => {
        const {rec, clock, cpu} = setup();
        clock.t = P;
        rec.start({seconds: 60});
        clock.t += 60e6;
        cpu.ticks = 600;
        const b = rec.stop('time');
        eq(b.shellCpuPct, 10, 'cpu');
        eq(b.elapsed, 60, 'elapsed');
        assert(Number.isFinite(b.probeSelfPct), 'self finite');
        eq(b.unreliable, b.probeSelfPct > 2, 'unreliable flag');
    }],
    ['shell cpu divides by the clock tick rate it is given', () => {
        const {rec, clock, cpu} = setup({ticksPerSec: 250});
        clock.t = P;
        rec.start({seconds: 60});
        clock.t += 60e6;
        cpu.ticks = 600;
        eq(rec.stop('time').shellCpuPct, 4, 'cpu at 250 ticks/s');
    }],
    ['clock tick rate from the aux vector, 100 when it is missing or odd', () => {
        const auxv64 = pairs => new Uint8Array(new BigUint64Array(pairs.flat().map(BigInt)).buffer);
        const auxv32 = pairs => new Uint8Array(new Uint32Array(pairs.flat()).buffer);
        eq(clockTicksFromAuxv(auxv64([[6, 4096], [17, 250], [0, 0]])), 250, 'AT_CLKTCK');
        eq(clockTicksFromAuxv(auxv32([[6, 4096], [17, 1024], [0, 0]]), 4), 1024, '32-bit words');
        eq(clockTicksFromAuxv(auxv64([[6, 4096], [0, 0]])), 100, 'missing');
        eq(clockTicksFromAuxv(auxv64([[0, 0], [17, 250]])), 100, 'after AT_NULL');
        eq(clockTicksFromAuxv(auxv64([[17, 0], [0, 0]])), 100, 'zero');
        eq(clockTicksFromAuxv(auxv64([[17, 1e7], [0, 0]])), 100, 'absurd');
        eq(clockTicksFromAuxv(new Uint8Array(13)), 100, 'odd size');
        eq(clockTicksFromAuxv(new Uint8Array(0)), 100, 'empty');
        eq(clockTicksFromAuxv(null), 100, 'null');
    }],
    ['clock tick rate of this process matches getconf CLK_TCK', () => {
        const [, out] = GLib.spawn_command_line_sync('getconf CLK_TCK');
        eq(clockTicksPerSec(), Number(new TextDecoder().decode(out).trim()), 'CLK_TCK');
    }],
    ['default cpu reader parses /proc/self/stat', () => {
        const t = readProcSelfTicks();
        assert(Number.isFinite(t) && t >= 0, `ticks ${t}`);
    }],
];
