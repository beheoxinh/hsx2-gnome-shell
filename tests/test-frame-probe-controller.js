// Frame probe controller: request handling, phases, saved results and the
// one-line summary. Fake settings, recorders and timers; no shell.
import {FrameProbeController, BOOT_FLAG}
    from '../modules/alienware-gnome-customizer-manager@hsx2coder/subsystems/frame-probe/controller.js';
import {summaryLine, detailLines, isRunActive, isAnswered, errorMessage}
    from '../modules/alienware-gnome-customizer-manager@hsx2coder/subsystems/frame-probe/format.js';

function assert(cond, msg) {
    if (!cond)
        throw new Error(msg);
}

function eq(a, b, msg) {
    if (JSON.stringify(a) !== JSON.stringify(b))
        throw new Error(`${msg}: ${JSON.stringify(a)} !== ${JSON.stringify(b)}`);
}

function fakeSettings(init = {}) {
    const v = {'frame-probe-request': '', 'frame-probe-state': '', 'frame-probe-results': '[]', 'frame-probe-next-login': 0, ...init};
    const h = [];
    return {
        v, h,
        get_string: k => v[k],
        get_int: k => v[k],
        set_int(k, x) {
            v[k] = x;
        },
        set_string(k, x) {
            if (v[k] === x)
                return;
            v[k] = x;
            for (const [s, fn] of [...h]) {
                if (s === `changed::${k}`)
                    fn(this, k);
            }
        },
        connectObject(s, fn, owner) {
            h.push([s, fn, owner]);
        },
        disconnectObject(owner) {
            for (let i = h.length - 1; i >= 0; i--) {
                if (h[i][2] === owner)
                    h.splice(i, 1);
            }
        },
    };
}

function fakeRecorders() {
    const made = [];
    return {
        made,
        make: onError => {
            const r = {
                onError, started: null, recording: false,
                start(o) {
                    this.started = o;
                    this.recording = true;
                },
                stop(reason) {
                    if (!this.recording)
                        return null;
                    this.recording = false;
                    return {stoppedBy: reason, error: null, monitors: [], stalls: {}, events: {}};
                },
            };
            made.push(r);
            return r;
        },
    };
}

function fakeTimers() {
    const live = new Map();
    const idles = [];
    let n = 0;
    return {
        live, idles,
        add(ms, fn) {
            live.set(++n, {ms, fn});
            return n;
        },
        idle(fn) {
            idles.push(fn);
        },
        flushIdle() {
            for (const fn of idles.splice(0))
                fn();
        },
        remove(id) {
            live.delete(id);
        },
        fire(id) {
            const t = live.get(id);
            if (t && !t.fn())
                live.delete(id);
        },
        byMs(ms) {
            for (const [id, t] of live) {
                if (t.ms === ms)
                    return id;
            }
            throw new Error(`no live ${ms} ms timer in ${JSON.stringify([...live.values()].map(t => t.ms))}`);
        },
        fireMs(ms) {
            this.fire(this.byMs(ms));
        },
        sizes() {
            return [...live.values()].map(t => t.ms).sort((a, b) => a - b);
        },
    };
}

const N = 1765350000000;

function controller(s, rec, timers, notes, env) {
    return new FrameProbeController({
        settings: s, makeRecorder: rec.make, timers, isLocked: () => env.locked,
        notify: (t, b) => notes.push([t, b]), nowMs: () => env.now, nowIso: () => 'ISO', shellVersion: '50.6',
    });
}

function setup(init) {
    delete globalThis[BOOT_FLAG];
    const s = fakeSettings(init), rec = fakeRecorders(), timers = fakeTimers(), notes = [], env = {now: N, locked: false};
    const c = controller(s, rec, timers, notes, env);
    const req = o => s.set_string('frame-probe-request', JSON.stringify(o));
    const state = () => JSON.parse(s.v['frame-probe-state'] || 'null');
    const results = () => JSON.parse(s.v['frame-probe-results']);
    return {s, rec, timers, notes, env, c, req, state, results};
}

/** started, a 60 s request made and its 5 s wait fired */
function recording(init) {
    const ctx = setup(init);
    ctx.c.start();
    ctx.req({id: N, seconds: 60, note: 'base'});
    ctx.timers.fireMs(5000);
    return ctx;
}

export default [
    ['request waits 5 s, records, saves', () => {
        const {c, req, state, timers, rec, results, notes} = setup();
        c.start();
        req({id: N, seconds: 60, note: 'base'});
        eq(state(), {id: N, phase: 'waiting', endsAt: N + 65000}, 'waiting');
        eq(timers.sizes(), [5000, 70000], 'wait and guard timers');
        eq(c.phase, 'waiting', 'phase');
        timers.fireMs(5000);
        eq(rec.made[0].started.seconds, 60, 'recorder started');
        eq(state().phase, 'recording', 'recording');
        eq(c.phase, 'recording', 'phase');
        timers.fireMs(60000);
        const r = results()[0];
        eq([r.v, r.id, r.note, r.trigger, r.startedAt, r.seconds, r.shell, r.stoppedBy],
            [1, N, 'base', 'manual', 'ISO', 60, '50.6', 'time'], 'result');
        eq(state(), {id: N, phase: 'done'}, 'done');
        eq(notes.length, 1, 'notified');
        eq(notes[0][0], 'Smoothness probe', 'title');
        eq(timers.live.size, 0, 'no timer');
        eq(c.phase, 'idle', 'idle again');
    }],
    ['stop request saves a partial result', () => {
        const {req, state, timers, results} = recording();
        req({id: N + 1, stop: true});
        eq(results()[0].stoppedBy, 'user', 'stoppedBy');
        eq(state().phase, 'done', 'done');
        eq(timers.live.size, 0, 'no timer');
    }],
    ['stop while waiting cancels', () => {
        const {c, req, state, timers, rec, results} = setup();
        c.start();
        req({id: N, seconds: 60});
        req({id: N + 1, stop: true});
        eq([state().phase, state().error], ['error', 'cancelled'], 'cancelled');
        eq(results(), [], 'no result');
        eq(rec.made.length, 0, 'no recorder');
        eq(timers.live.size, 0, 'no timer');
    }],
    ['start while busy is ignored', () => {
        const {c, req, state, timers, rec} = setup();
        c.start();
        req({id: N, seconds: 60});
        req({id: N + 1, seconds: 30});
        eq(state().id, N, 'waiting keeps the first id');
        timers.fireMs(5000);
        req({id: N + 2, seconds: 30});
        eq(state().id, N, 'recording keeps the first id');
        eq(rec.made.length, 1, 'one recorder');
    }],
    ['stale request ignored', () => {
        const {c, req, s, timers} = setup();
        c.start();
        req({id: N - 60000, seconds: 60});
        eq(s.v['frame-probe-state'], '', 'state untouched');
        eq(timers.live.size, 0, 'no timer');
    }],
    ['stored request not replayed on start', () => {
        const {c, s, timers} = setup({'frame-probe-request': JSON.stringify({id: N, seconds: 60})});
        c.start();
        eq(timers.live.size, 0, 'no timer');
        eq(s.v['frame-probe-state'], '', 'state untouched');
    }],
    ['request while locked refused', () => {
        const {c, req, state, timers, env} = setup();
        c.start();
        env.locked = true;
        req({id: N, seconds: 60});
        eq(state(), {id: N, phase: 'error', error: 'locked'}, 'locked');
        eq(timers.live.size, 0, 'no timer');
    }],
    ['disable while recording saves partial from an idle, without notify', () => {
        const {c, s, timers, results, state, rec, notes} = recording();
        c.stop();
        eq(rec.made[0].recording, false, 'recorder stopped inside stop()');
        eq(s.h.length, 0, 'disconnected');
        eq(timers.live.size, 0, 'no timer');
        eq(results(), [], 'no settings write inside stop() (lock path)');
        eq(state().phase, 'recording', 'state not written inside stop()');
        eq(timers.idles.length, 1, 'one idle queued');
        timers.flushIdle();
        eq(results()[0].stoppedBy, 'disable', 'saved by the idle');
        eq(state(), {id: N, phase: 'done'}, 'done');
        eq(notes.length, 0, 'no notify');
    }],
    ['disable while waiting', () => {
        const {c, req, state, timers, results, s} = setup();
        c.start();
        req({id: N, seconds: 60});
        c.stop();
        eq(results(), [], 'no result');
        eq(state(), {id: N, phase: 'error', error: 'disabled'}, 'disabled');
        eq(timers.live.size, 0, 'no timer');
        eq(s.h.length, 0, 'disconnected');
    }],
    ['next login measured once per shell process', () => {
        const a = setup({'frame-probe-next-login': 30});
        a.c.start();
        eq(a.timers.sizes().includes(5000), false, 'no wait');
        eq(a.rec.made[0].started.seconds, 30, 'seconds');
        eq(a.s.v['frame-probe-next-login'], 0, 'key cleared');
        a.timers.fireMs(30000);
        eq(a.results()[0].trigger, 'login', 'trigger');
        a.c.stop();
        // the extension is enabled again in the same shell process (unlock rebuild)
        a.s.set_int('frame-probe-next-login', 30);
        const again = controller(a.s, a.rec, a.timers, a.notes, a.env);
        again.start();
        eq(a.rec.made.length, 1, 'not measured again');
        eq(a.s.v['frame-probe-next-login'], 30, 'key kept');
        again.stop();
        const b = setup({'frame-probe-next-login': 5});
        b.c.start();
        eq(b.rec.made[0].started.seconds, 10, 'clamped to 10');
        b.c.stop();
    }],
    ['next login is kept when the first enable finds the screen locked', () => {
        const {c, s, rec, env, timers} = setup({'frame-probe-next-login': 30});
        env.locked = true;
        c.start();
        eq(s.v['frame-probe-next-login'], 30, 'key kept for the next login');
        eq(rec.made.length, 0, 'no recorder');
        eq(s.v['frame-probe-state'], '', 'state untouched');
        eq(timers.live.size, 0, 'no timer');
        c.stop();
    }],
    ['recorder error saves an error result', () => {
        const {rec, state, results, timers} = recording();
        rec.made[0].onError(new Error('boom'));
        eq(results()[0].stoppedBy, 'error', 'stoppedBy');
        assert(String(results()[0].error).includes('boom'), `error ${results()[0].error}`);
        eq(state().phase, 'error', 'state');
        assert(String(state().error).includes('boom'), `state error ${state().error}`);
        eq(timers.live.size, 0, 'no timer');
    }],
    ['guard timer ends a stuck run', () => {
        const {timers, results} = recording();
        timers.fireMs(70000);
        eq(results()[0].stoppedBy, 'time', 'stoppedBy');
        eq(timers.live.size, 0, 'no timer');
    }],
    ['malformed results key is replaced', () => {
        const {timers, results} = recording({'frame-probe-results': 'garbage'});
        timers.fireMs(60000);
        eq(results().length, 1, 'one result');
    }],
    ['summary line names the worst monitor', () => {
        const mon = (connector, pct, p99) => ({connector, cpuMs: {p50: 1, p95: 2, p99, max: 30}, late: {count: 3, pct, sumMs: 9}});
        const line = summaryLine({
            v: 1,
            monitors: [mon('eDP-1', 0.2, 3.1), mon('HDMI-1', 1.5, 12.4)],
            stalls: {'50': 1, '100': 1, '200': 0},
        });
        assert(line.includes('HDMI-1') && line.includes('12.4'), line);
        assert(!line.includes('\n'), 'one line');
        const empty = summaryLine({v: 1});
        assert(typeof empty === 'string' && empty.length > 0, `empty ${empty}`);
    }],
    ['detail lines cover monitors, stalls, probe cost', () => {
        const mon = (connector, refreshHz, cpuMs) => ({
            connector, refreshHz, frames: 900,
            cpuMs: {p50: 0.9, p95: 2.1, p99: 3.8, max: cpuMs},
            late: {count: 41, pct: 0.45, sumMs: 120},
            vblankGaps: {'1': 600, '2': 200, '3': 50, '4': 12, '5-8': 3, '9-16': 0, '17+': 1},
            worst: [{t: 12.3, cpuMs, updateMs: 9.8, prepareMs: 0.2, paintMs: 4.2, lateMs: 10, event: 'overview-showing'}],
        });
        const lines = detailLines({
            v: 1,
            monitors: [mon('eDP-1', 240, 14.2), mon('HDMI-1', 100, 7.7), mon('DP-1', 60, 5.5)],
            stalls: {'8': 9, '16': 4, '33': 0, '50': 1, '100': 0, '200': 0, maxMs: 61.3, totalMs: 140, worst: []},
            probeSelfPct: 0.37,
            shellCpuPct: 21.4,
        });
        assert(Array.isArray(lines) && lines.every(l => typeof l === 'string' && !l.includes('\n')), 'string lines');
        for (const c of ['eDP-1', 'HDMI-1', 'DP-1'])
            eq(lines.filter(l => l.split(/[\s·:]+/).includes(c)).length, 1, `${c} lines`);
        assert(lines.some(l => l.includes('61.3')), `stall max in ${lines.join(' | ')}`);
        assert(lines.some(l => l.includes('0.37')), `probe cost in ${lines.join(' | ')}`);
        assert(lines.some(l => l.includes('262')), `vblank gaps 2-4 sum in ${lines.join(' | ')}`);
    }],
    ['detail lines tolerate missing fields', () => {
        for (const r of [{v: 1, id: 1}, {v: 1, monitors: [{}]}, {v: 1, monitors: [null, 3], stalls: 'x'}, null]) {
            const lines = detailLines(r);
            assert(Array.isArray(lines) && lines.length > 0, `lines for ${JSON.stringify(r)}`);
            assert(lines.every(l => typeof l === 'string' && !l.includes('undefined') && !l.includes('NaN')),
                `no undefined/NaN: ${lines.join(' | ')}`);
        }
        assert(detailLines({v: 1, monitors: [{}]}).some(l => l.includes('–')), 'missing values print –');
    }],
    ['a run left unfinished by a shell restart is not active', () => {
        const endsAt = 1_000_000;
        assert(isRunActive({phase: 'waiting', endsAt}, endsAt - 60000), 'waiting');
        assert(isRunActive({phase: 'recording', endsAt}, endsAt + 9000), 'recording within the guard');
        assert(!isRunActive({phase: 'recording', endsAt}, endsAt + 10001), 'stale recording');
        assert(!isRunActive({phase: 'recording'}, endsAt), 'no endsAt');
        assert(!isRunActive({phase: 'done', endsAt}, endsAt - 1), 'done');
        assert(!isRunActive(null, 0) && !isRunActive({}, 0), 'empty state');
    }],
    ['detail lines round hand-edited numbers', () => {
        const lines = detailLines({v: 1, monitors: [{connector: 'X-1', refreshHz: 59.999999999,
            cpuMs: {p50: 4.1999999999999, p95: 1, p99: 1, max: 1}}]});
        const text = lines.join(' | ');
        assert(text.includes('4.2') && text.includes('60 Hz') && !text.includes('4.1999') && !text.includes('59.99'), text);
    }],
    ['prefs sees the shell answer a start, a stop and a refused start', () => {
        const {c, s, req, env} = setup();
        c.start();
        const ask = request => {
            const before = s.v['frame-probe-state'];
            req(request);
            return isAnswered(request, before, s.v['frame-probe-state']);
        };
        assert(ask({id: N, seconds: 60, note: ''}), 'start answered by waiting');
        assert(ask({id: N + 1, stop: true}), 'stop answered by cancelled');
        env.locked = true;
        assert(ask({id: N + 2, seconds: 60, note: ''}), 'start answered by locked');
    }],
    ['prefs sees no answer when nothing in the shell acts on the request', () => {
        // the shell still runs code from before the update, or the extension is off
        const {s, req} = setup();
        const start = {id: N, seconds: 60, note: ''};
        const before = s.v['frame-probe-state'];
        req(start);
        assert(!isAnswered(start, before, s.v['frame-probe-state']), 'start, state unchanged');
        assert(!isAnswered(start, before, JSON.stringify({id: N - 5, phase: 'done'})), 'another run\'s state');
        assert(!isAnswered({id: N + 1, stop: true}, before, before), 'stop, state unchanged');
        assert(!isAnswered(start, before, 'garbage'), 'malformed state');
        assert(!isAnswered(null, before, JSON.stringify({id: N, phase: 'waiting'})), 'no request');
    }],
    ['probe line names what it counts: handler time, not the timer wakeups', () => {
        const lines = detailLines({v: 1, probeSelfPct: 0.4, shellCpuPct: 21, monitors: [], stalls: {}});
        const line = lines.find(l => l.includes('0.4%'));
        assert(line?.startsWith('Probe handlers 0.4% of the run'), `line ${line}`);
        assert(line.includes('4 ms timer wakeups not counted'), `wakeups in ${line}`);
        assert(line.includes('shell CPU 21% of one core'), `shell cpu in ${line}`);
        assert(!lines.some(l => l.includes('Probe cost')), 'old label gone');
    }],
    ['status text only for the known errors, never for prototype keys', () => {
        eq(errorMessage('locked'), 'Not started: the screen was locked', 'locked');
        eq(errorMessage('cancelled'), 'Cancelled before recording started', 'cancelled');
        for (const k of ['toString', 'constructor', '__proto__', 'hasOwnProperty', '', undefined, null, 42])
            eq(errorMessage(k), null, `unknown ${String(k)}`);
    }],
    ['summary line prints – for missing numbers, not 0', () => {
        const line = summaryLine({v: 1, monitors: [{connector: 'DP-9'}], stalls: 'x'});
        assert(line.includes('DP-9') && line.includes('–'), line);
        assert(!/\b0 ms\b|\b0%/.test(line), `no invented zeros: ${line}`);
    }],
];
