// Main loop turns shared by the suite's staged builds.
//
// GLib dispatches every ready source of the best priority in one go, with no
// frame in between. During an unlock several modules each queued their next
// piece of work as a PRIORITY_LOW idle (the suite's next module, a
// dash-to-panel geometry reset, System Monitor's build), so those pieces ran
// back to back: one 106 ms stretch with no frame on the headless testbed.
//
// Jobs queued here share a single idle that runs one job per main loop
// iteration, in the order they were queued. A due frame, input and D-Bus
// replies get in between any two jobs. PRIORITY_LOW puts each job behind a
// due frame (the frame clock runs at a higher priority) and behind the
// default idles the previous job queued.
//
// The queue is module state: ES modules stay loaded across disable()/enable(),
// and every owner cancels its own jobs when it is disabled.

import GLib from 'gi://GLib';

const queue = [];
let head = 0;
let sourceId = 0;

function pump() {
    sourceId = 0;
    let job = null;
    while (head < queue.length) {
        const next = queue[head];
        queue[head++] = null;
        if (next && !next.cancelled) {
            job = next;
            break;
        }
    }
    if (head >= queue.length) {
        queue.length = 0;
        head = 0;
    } else if (head > 64 && head * 2 >= queue.length) {
        queue.splice(0, head);
        head = 0;
    }
    if (head < queue.length)
        arm();
    job?.run();
    return GLib.SOURCE_REMOVE;
}

function arm() {
    if (!sourceId && head < queue.length)
        sourceId = GLib.idle_add(GLib.PRIORITY_LOW, pump);
}

/** One owner's jobs in the shared queue. */
export class Turns {
    #jobs = new Set();
    #cancelled = false;
    #frameCancels = new Set();

    /**
     * Run `fn` in a main loop turn of its own, after the jobs queued before it.
     * @param {Function} fn
     */
    run(fn) {
        this.#queue(fn, null);
    }

    /**
     * @returns {Promise<boolean>} true at the start of a turn of its own,
     *   false once cancel() has run
     */
    next() {
        return new Promise(resolve => this.#queue(() => resolve(true), () => resolve(false)));
    }

    /**
     * Wait for a queued turn and then wait until the compositor finishes
     * painting a frame (or `capMs` elapses when outputs are off / headless).
     * @param {number} [capMs=16]
     * @returns {Promise<boolean>} false once cancel() has run
     */
    nextFrame(capMs = 34) {
        return new Promise(resolve => {
            this.#queue(() => {
                if (this.#cancelled) {
                    resolve(false);
                    return;
                }
                const stage = typeof global !== 'undefined' ? global?.stage : null;
                if (!stage || typeof stage.connect !== 'function') {
                    resolve(true);
                    return;
                }
                let paintId = 0;
                let timerId = 0;
                let idleId = 0;
                let done = false;
                let cleanup = null;

                const stop = () => {
                    if (paintId) {
                        try { stage.disconnect(paintId); } catch {}
                        paintId = 0;
                    }
                    if (timerId) {
                        GLib.source_remove(timerId);
                        timerId = 0;
                    }
                    if (idleId) {
                        GLib.source_remove(idleId);
                        idleId = 0;
                    }
                    if (cleanup)
                        this.#frameCancels.delete(cleanup);
                };

                const finish = ok => {
                    if (done)
                        return;
                    done = true;
                    stop();
                    resolve(ok);
                };

                cleanup = () => finish(false);
                this.#frameCancels.add(cleanup);

                try {
                    paintId = stage.connect('after-paint', () => {
                        if (!idleId && !done) {
                            idleId = GLib.idle_add(GLib.PRIORITY_HIGH_IDLE, () => {
                                idleId = 0;
                                finish(!this.#cancelled);
                                return GLib.SOURCE_REMOVE;
                            });
                        }
                    });
                } catch {
                    paintId = 0;
                }

                timerId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, capMs, () => {
                    timerId = 0;
                    finish(!this.#cancelled);
                    return GLib.SOURCE_REMOVE;
                });
            }, () => resolve(false));
        });
    }

    /** Drop the jobs that have not run yet; later run()/next() do nothing. */
    cancel() {
        this.#cancelled = true;
        for (const cancelFrame of [...this.#frameCancels])
            cancelFrame();
        this.#frameCancels.clear();
        for (const job of this.#jobs) {
            job.cancelled = true;
            job.cancel?.();
        }
        this.#jobs.clear();
        if (head >= queue.length) {
            queue.length = 0;
            head = 0;
            if (sourceId) {
                GLib.source_remove(sourceId);
                sourceId = 0;
            }
        }
    }

    #queue(fn, cancel) {
        if (this.#cancelled) {
            cancel?.();
            return;
        }
        const job = {
            cancelled: false,
            run: () => {
                this.#jobs.delete(job);
                if (job.cancelled)
                    return;
                try {
                    fn();
                } catch (e) {
                    logError(e, '[alienware-suite] staged turn');
                }
            },
            cancel,
        };
        this.#jobs.add(job);
        queue.push(job);
        arm();
    }
}
