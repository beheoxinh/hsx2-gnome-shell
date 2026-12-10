/**
 * Frame probe controller: turns `frame-probe-request` changes (written by
 * prefs) into one bounded recording, publishes its phase in
 * `frame-probe-state`, and saves the result in `frame-probe-results`.
 *
 * Phases: idle → waiting (5 s to switch to the task to measure) → recording
 * → idle. Only a change of the request key is acted on: a value left there
 * from an earlier session is never replayed. A guard timer ends any run that
 * outlives its end timer. Timers and the recorder are injected, so this file
 * has no shell imports.
 */
import {LIMITS, parseRequest, parseResults, pushResult} from './stats.js';
import {summaryLine} from './format.js';

/** set on globalThis by the first start() of a shell process */
export const BOOT_FLAG = '__alienwareFrameProbeBooted';

const clampSeconds = n => Math.min(LIMITS.maxSeconds, Math.max(LIMITS.minSeconds, Math.round(n)));
const errorText = e => (e ? String(e.message ?? e) : null);

export class FrameProbeController {
    #settings;
    #makeRecorder;
    #isLocked;
    #notify;
    #timers;
    #nowMs;
    #nowIso;
    #shellVersion;

    #connected = false;
    #phase = 'idle';
    #run = null;
    #recorder = null;
    #waitId = 0;
    #endId = 0;
    #guardId = 0;

    constructor({settings, makeRecorder, isLocked, notify, timers, nowMs = Date.now, nowIso, shellVersion}) {
        this.#settings = settings;
        this.#makeRecorder = makeRecorder;
        this.#isLocked = isLocked;
        this.#notify = notify;
        this.#timers = timers;
        this.#nowMs = nowMs;
        this.#nowIso = nowIso;
        this.#shellVersion = shellVersion;
    }

    get phase() {
        return this.#phase;
    }

    start() {
        if (this.#connected)
            return;
        this.#settings.connectObject('changed::frame-probe-request', () => this.#onRequest(), this);
        this.#connected = true;
        if (globalThis[BOOT_FLAG])
            return;
        globalThis[BOOT_FLAG] = true;
        const n = this.#settings.get_int('frame-probe-next-login');
        // a first enable that finds the screen locked (not reached today: the
        // suite is off while locked) leaves the flag for the next login
        if (n > 0 && !this.#isLocked()) {
            this.#settings.set_int('frame-probe-next-login', 0);
            this.#startRun({id: this.#nowMs(), seconds: clampSeconds(n), note: '', trigger: 'login'}, 0);
        }
    }

    /** disable: a recording is saved without a notification, a wait is dropped */
    stop() {
        if (this.#phase === 'recording') {
            this.#finish('disable');
        } else if (this.#phase === 'waiting') {
            const id = this.#run.id;
            this.#reset();
            this.#writeState({id, phase: 'error', error: 'disabled'});
        }
        this.#clearTimers();
        if (this.#connected) {
            this.#settings.disconnectObject(this);
            this.#connected = false;
        }
    }

    #onRequest() {
        const r = parseRequest(this.#settings.get_string('frame-probe-request'), this.#nowMs());
        if (r.kind === 'ignore') {
            if (r.reason === 'malformed')
                console.log('[frame-probe] ignored a malformed request');
            return;
        }
        if (r.kind === 'stop') {
            this.#onStopRequest();
            return;
        }
        this.#startRun({id: r.id, seconds: r.seconds, note: r.note, trigger: 'manual'}, LIMITS.delayMs);
    }

    #onStopRequest() {
        if (this.#phase === 'recording') {
            this.#finish('user');
        } else if (this.#phase === 'waiting') {
            const id = this.#run.id;
            this.#reset();
            this.#writeState({id, phase: 'error', error: 'cancelled'});
        }
    }

    #startRun(run, delayMs) {
        if (this.#phase !== 'idle')
            return;
        if (this.#isLocked()) {
            this.#writeState({id: run.id, phase: 'error', error: 'locked'});
            return;
        }
        this.#run = run;
        const totalMs = delayMs + run.seconds * 1000;
        this.#guardId = this.#timers.add(totalMs + LIMITS.guardExtraMs, () => {
            this.#guardId = 0;
            this.#finish('time');
            return false;
        });
        if (delayMs <= 0) {
            this.#record();
            return;
        }
        this.#phase = 'waiting';
        this.#writeState({id: run.id, phase: 'waiting', endsAt: this.#nowMs() + totalMs});
        this.#waitId = this.#timers.add(delayMs, () => {
            this.#waitId = 0;
            this.#record();
            return false;
        });
    }

    #record() {
        const run = this.#run;
        try {
            this.#recorder = this.#makeRecorder(e => this.#finish('error', e));
            this.#recorder.start({seconds: run.seconds});
        } catch (e) {
            try {
                this.#recorder?.stop('error');
            } catch {}
            this.#reset();
            this.#writeState({id: run.id, phase: 'error', error: errorText(e)});
            return;
        }
        run.startedAt = this.#nowIso();
        this.#phase = 'recording';
        this.#writeState({id: run.id, phase: 'recording', endsAt: this.#nowMs() + run.seconds * 1000});
        this.#endId = this.#timers.add(run.seconds * 1000, () => {
            this.#endId = 0;
            this.#finish('time');
            return false;
        });
    }

    #finish(reason, err = null) {
        if (this.#phase === 'waiting') {
            const id = this.#run.id;
            this.#reset();
            this.#writeState({id, phase: 'error', error: 'timeout'});
            return;
        }
        if (this.#phase !== 'recording')
            return;
        const run = this.#run, recorder = this.#recorder;
        this.#reset();
        let body = null;
        try {
            body = recorder.stop(reason);
        } catch (e) {
            err ??= e;
        }
        if (reason !== 'disable') {
            this.#save(run, body, reason, err);
            return;
        }
        // disable() runs in the lock path: only the recorder stops there. The
        // two GSettings writes and the JSON work (1.3 ms of the 2.2 ms measured
        // on the testbed) go to one low-priority idle. It holds the settings
        // and the result only, and runs once; a shell killed first loses the
        // cut run (spec §5.5).
        this.#timers.idle(() => {
            try {
                this.#save(run, body, reason, err);
            } catch (e) {
                console.error('[frame-probe] saving the run cut by disable failed', e);
            }
            return false;
        });
    }

    #save(run, body, reason, err) {
        if (!body) {
            this.#writeState({id: run.id, phase: 'error', error: errorText(err) ?? 'no data'});
            return;
        }
        const result = {
            v: 1, id: run.id, note: run.note, trigger: run.trigger,
            startedAt: run.startedAt, seconds: run.seconds, shell: this.#shellVersion,
            ...body,
        };
        if (!result.error && err)
            result.error = errorText(err);
        const list = pushResult(parseResults(this.#settings.get_string('frame-probe-results')), result);
        this.#settings.set_string('frame-probe-results', JSON.stringify(list));
        this.#writeState(reason === 'error'
            ? {id: run.id, phase: 'error', error: result.error ?? 'error'}
            : {id: run.id, phase: 'done'});
        if (reason !== 'disable')
            this.#notify('Smoothness probe', summaryLine(result));
    }

    /** back to idle: timers removed, run and recorder dropped */
    #reset() {
        this.#clearTimers();
        this.#run = null;
        this.#recorder = null;
        this.#phase = 'idle';
    }

    #clearTimers() {
        for (const id of [this.#waitId, this.#endId, this.#guardId]) {
            if (id)
                this.#timers.remove(id);
        }
        this.#waitId = this.#endId = this.#guardId = 0;
    }

    #writeState(state) {
        this.#settings.set_string('frame-probe-state', JSON.stringify(state));
    }
}
