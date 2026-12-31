// One line a minute about the shell process, to find leaks and busy loops
// after the fact: tools/diag/suite-report.py reads it. Errors are not written
// here, the journal keeps them.

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

import {getGuardStats} from './guard.js';

const SECONDS = 60;
const INITIAL_DELAY_S = 5;
// walking the whole stage costs more than the rest: one sample in ten does it
const ACTORS_EVERY = 10;
const MAX_BYTES = 1 << 20; // about twelve days, and one older file
const TICKS_PER_SECOND = 100; // USER_HZ, what /proc counts CPU time in
export const METRICS_HEADER =
    'time,pid,rss_mb,cpu_pct,fds,actors,monitors,rss_anon_mb,rss_shmem_mb,hwm_mb,threads,helpers_rss_mb,guard_errors\n';

const HELPER_PATTERNS = [
    'liveWallpaper/renderer.js',
    'liveWallpaper/transcode.js',
    'desktop-enable-gnome@hsx2coder/app/ding.js',
    'portal-picker/picker.js',
    'gpu_reader.sh',
];

const DECODER = new TextDecoder();
const ENCODER = new TextEncoder();

export const metricsFile = () =>
    GLib.build_filenamev([GLib.get_user_state_dir(), 'hsx2-suite', 'metrics.csv']);

function readText(path) {
    const [, bytes] = GLib.file_get_contents(path);
    return DECODER.decode(bytes);
}

/**
 * Parse memory and thread fields from a Linux `/proc/<pid>/status` snapshot.
 * @param {string} statusText
 * @returns {{rssMb: number, anonMb: number, shmemMb: number, hwmMb: number, threads: number}}
 */
export function parseStatusFields(statusText) {
    const kb = key => Number(new RegExp(`^${key}:\\s*(\\d+)`, 'm').exec(statusText)?.[1] ?? 0) / 1024;
    const threads = Number(/^Threads:\s*(\d+)/m.exec(statusText)?.[1] ?? 0);
    return {
        rssMb: kb('VmRSS'),
        anonMb: kb('RssAnon'),
        shmemMb: kb('RssShmem'),
        hwmMb: kb('VmHWM'),
        threads,
    };
}

/**
 * Return true when a `/proc/<pid>/cmdline` string belongs to one of the
 * suite's out-of-process helper scripts (live wallpaper, DING, portal picker, GPU reader).
 * @param {string} cmdline
 * @returns {boolean}
 */
const HELPER_EXES = new Set([
    'gjs',
    'gjs-console',
    'bash',
    'sh',
    'org.freedesktop.impl.portal.desktop.hsx2',
]);

export function isHelperCmdline(cmdline) {
    if (!cmdline || cmdline.includes('--headless'))
        return false;
    const first = cmdline.trimStart().split(/\s+/, 1)[0] ?? '';
    const exe = first.includes('/') ? first.slice(first.lastIndexOf('/') + 1) : first;
    if (!HELPER_EXES.has(exe))
        return false;
    return HELPER_PATTERNS.some(pat => cmdline.includes(pat));
}

function cpuTicks() {
    // the name in brackets may hold spaces: count fields after it
    const stat = readText('/proc/self/stat');
    const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
    return Number(fields[11]) + Number(fields[12]);
}

function openFiles() {
    const dir = GLib.Dir.open('/proc/self/fd', 0);
    let n = 0;
    while (dir.read_name() !== null)
        n++;
    dir.close();
    return n;
}

function countActors(actor) {
    let n = 1;
    for (let child = actor.get_first_child(); child; child = child.get_next_sibling())
        n += countActors(child);
    return n;
}

/**
 * Asynchronously sum VmRSS (MB) of live suite helper processes without
 * blocking the compositor main loop.
 * @param {Gio.Cancellable} cancellable
 * @param {(mb: number|null) => void} done Null means the scan was unavailable.
 */
function scanHelpersRssAsync(cancellable, done) {
    const procDir = Gio.File.new_for_path('/proc');
    const pids = [];
    procDir.enumerate_children_async(
        'standard::name', Gio.FileQueryInfoFlags.NONE, GLib.PRIORITY_LOW, cancellable,
        (_f, res) => {
            let enumerator = null;
            try {
                enumerator = procDir.enumerate_children_finish(res);
            } catch {
                done(null);
                return;
            }
            const nextBatch = () => {
                if (cancellable.is_cancelled()) {
                    try { enumerator.close_async(GLib.PRIORITY_LOW, null, null); } catch {}
                    return;
                }
                enumerator.next_files_async(64, GLib.PRIORITY_LOW, cancellable, (_e, batchRes) => {
                    let infos = null;
                    try {
                        infos = enumerator.next_files_finish(batchRes);
                    } catch {
                        try { enumerator.close_async(GLib.PRIORITY_LOW, null, null); } catch {}
                        done(null);
                        return;
                    }
                    if (!infos || infos.length === 0) {
                        try { enumerator.close_async(GLib.PRIORITY_LOW, null, null); } catch {}
                        inspectPids(pids, cancellable, done);
                        return;
                    }
                    for (const info of infos) {
                        const name = info.get_name();
                        if (name && /^[0-9]+$/.test(name))
                            pids.push(name);
                    }
                    nextBatch();
                });
            };
            nextBatch();
        },
    );
}

function inspectPids(pids, cancellable, done) {
    if (cancellable.is_cancelled())
        return;
    if (pids.length === 0) {
        done(0);
        return;
    }
    const CONCURRENCY = 16;
    let cursor = 0;
    let active = 0;
    let totalKb = 0;

    const finishOne = () => {
        active--;
        if (cancellable.is_cancelled())
            return;
        if (cursor < pids.length)
            startNext();
        else if (active === 0)
            done(totalKb / 1024);
    };

    const startNext = () => {
        if (cancellable.is_cancelled() || cursor >= pids.length)
            return;
        const pid = pids[cursor++];
        active++;
        const cmdFile = Gio.File.new_for_path(`/proc/${pid}/cmdline`);
        cmdFile.load_bytes_async(cancellable, (file, res) => {
            if (cancellable.is_cancelled()) {
                active--;
                return;
            }
            let bytes = null;
            try {
                const out = file.load_bytes_finish(res);
                bytes = Array.isArray(out) ? out[0] : out;
            } catch {
                finishOne();
                return;
            }
            const raw = bytes?.get_data();
            if (!raw || raw.length === 0) {
                finishOne();
                return;
            }
            const cmdline = DECODER.decode(raw).replace(/\0/g, ' ');
            if (!isHelperCmdline(cmdline)) {
                finishOne();
                return;
            }
            const statusFile = Gio.File.new_for_path(`/proc/${pid}/status`);
            statusFile.load_bytes_async(cancellable, (sf, sRes) => {
                if (cancellable.is_cancelled()) {
                    active--;
                    return;
                }
                try {
                    const out = sf.load_bytes_finish(sRes);
                    const sBytes = Array.isArray(out) ? out[0] : out;
                    const text = sBytes ? DECODER.decode(sBytes.get_data()) : '';
                    totalKb += Number(/^VmRSS:\s*(\d+)/m.exec(text)?.[1] ?? 0);
                } catch {}
                finishOne();
            });
        });
    };

    const workers = Math.min(CONCURRENCY, pids.length);
    for (let i = 0; i < workers; i++)
        startNext();
}

export class Metrics {
    #id = 0;
    #initialId = 0;
    #count = 0;
    #ticks = 0;
    #at = 0;
    #file;
    #seconds;
    #cancellable = null;
    #headerChecked = false;
    #writing = false;
    #pendingRows = [];
    #helpersRssMb = null;
    #scanningHelpers = false;

    constructor({path = metricsFile(), seconds = SECONDS} = {}) {
        this.#file = Gio.File.new_for_path(path);
        this.#seconds = seconds;
    }

    start() {
        if (this.#id || this.#initialId)
            return;
        GLib.mkdir_with_parents(this.#file.get_parent().get_path(), 0o700);
        this.#cancellable = new Gio.Cancellable();
        this.#ticks = cpuTicks();
        this.#at = GLib.get_monotonic_time();
        this.#refreshHelpersRss();

        if (this.#seconds > INITIAL_DELAY_S) {
            this.#initialId = GLib.timeout_add_seconds(GLib.PRIORITY_LOW, INITIAL_DELAY_S, () => {
                this.#initialId = 0;
                this.#runSample();
                return GLib.SOURCE_REMOVE;
            });
        }

        this.#id = GLib.timeout_add_seconds(GLib.PRIORITY_LOW, this.#seconds, () => {
            if (!this.#runSample()) {
                this.#id = 0;
                return GLib.SOURCE_REMOVE;
            }
            return GLib.SOURCE_CONTINUE;
        });
    }

    stop() {
        if (this.#initialId) {
            GLib.source_remove(this.#initialId);
            this.#initialId = 0;
        }
        if (this.#id) {
            GLib.source_remove(this.#id);
            this.#id = 0;
        }
        this.#cancellable?.cancel();
        this.#cancellable = null;
        this.#scanningHelpers = false;
        this.#writing = false;
        this.#pendingRows = [];
    }

    #runSample() {
        try {
            this.#sample();
            return true;
        } catch (e) {
            logError(e, '[alienware-suite] metrics stopped');
            return false;
        }
    }

    #refreshHelpersRss() {
        if (this.#scanningHelpers || !this.#cancellable || this.#cancellable.is_cancelled())
            return;
        this.#scanningHelpers = true;
        const cancellable = this.#cancellable;
        scanHelpersRssAsync(cancellable, mb => {
            if (this.#cancellable !== cancellable)
                return;
            this.#scanningHelpers = false;
            if (!cancellable.is_cancelled())
                this.#helpersRssMb = mb;
        });
    }

    #sample() {
        const ticks = cpuTicks(), at = GLib.get_monotonic_time();
        const elapsedSec = Math.max(0.001, (at - this.#at) / 1e6);
        const cpu = (ticks - this.#ticks) / TICKS_PER_SECOND / elapsedSec * 100;
        this.#ticks = ticks;
        this.#at = at;
        const status = parseStatusFields(readText('/proc/self/status'));
        const actors = this.#count++ % ACTORS_EVERY ? '' : countActors(global.stage);
        const helpersStr = this.#helpersRssMb !== null ? this.#helpersRssMb.toFixed(1) : '';
        const guardErrors = getGuardStats().totalErrors;
        this.#refreshHelpersRss();
        this.#append([
            GLib.DateTime.new_now_local().format('%FT%T'),
            new Gio.Credentials().get_unix_pid(),
            status.rssMb.toFixed(1),
            cpu.toFixed(2),
            openFiles(),
            actors,
            global.display.get_n_monitors(),
            status.anonMb.toFixed(1),
            status.shmemMb.toFixed(1),
            status.hwmMb.toFixed(1),
            status.threads,
            helpersStr,
            guardErrors,
        ].join(','));
    }

    #append(row) {
        const cancellable = this.#cancellable;
        if (!cancellable || cancellable.is_cancelled())
            return;
        this.#pendingRows.push(row);
        if (!this.#writing)
            this.#drainAppend();
    }

    #drainAppend() {
        const cancellable = this.#cancellable;
        if (!cancellable || cancellable.is_cancelled() || this.#pendingRows.length === 0) {
            this.#writing = false;
            return;
        }
        this.#writing = true;
        const rows = this.#pendingRows.splice(0);
        const batch = rows.join('\n');

        const finish = () => {
            if (this.#cancellable !== cancellable)
                return;
            if (cancellable.is_cancelled()) {
                this.#writing = false;
                return;
            }
            if (this.#pendingRows.length > 0)
                this.#drainAppend();
            else
                this.#writing = false;
        };

        const writeLine = (needsHeader) => {
            if (cancellable.is_cancelled()) {
                finish();
                return;
            }
            const bytes = new GLib.Bytes(ENCODER.encode(`${needsHeader ? METRICS_HEADER : ''}${batch}\n`));
            this.#file.append_to_async(Gio.FileCreateFlags.PRIVATE, GLib.PRIORITY_LOW, cancellable, (file, result) => {
                let stream;
                try {
                    stream = file.append_to_finish(result);
                } catch (e) {
                    if (!e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                        logError(e, '[alienware-suite] metrics not written');
                    finish();
                    return;
                }
                if (cancellable.is_cancelled()) {
                    stream.close_async(GLib.PRIORITY_LOW, null, () => finish());
                    return;
                }
                const writeRemaining = (chunk) => {
                    stream.write_bytes_async(chunk, GLib.PRIORITY_LOW, cancellable, (obj, writeRes) => {
                        let written = 0;
                        try {
                            written = obj.write_bytes_finish(writeRes);
                        } catch (e) {
                            if (!e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                                logError(e, '[alienware-suite] metrics write failed');
                            obj.close_async(GLib.PRIORITY_LOW, null, () => finish());
                            return;
                        }
                        if (written > 0 && written < chunk.get_size()) {
                            writeRemaining(chunk.new_from_bytes(written, chunk.get_size() - written));
                            return;
                        }
                        obj.close_async(GLib.PRIORITY_LOW, null, () => finish());
                    });
                };
                writeRemaining(bytes);
            });
        };

        const rotateAndWrite = () => {
            const backup = Gio.File.new_for_path(`${this.#file.get_path()}.1`);
            this.#file.move_async(backup, Gio.FileCopyFlags.OVERWRITE, GLib.PRIORITY_LOW, cancellable, null, (f, moveRes) => {
                try {
                    f.move_finish(moveRes);
                } catch (e) {
                    if (!e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                        logError(e, '[alienware-suite] metrics rotate failed');
                }
                this.#headerChecked = true;
                writeLine(true);
            });
        };

        this.#file.query_info_async('standard::size', Gio.FileQueryInfoFlags.NONE, GLib.PRIORITY_LOW, cancellable, (file, infoRes) => {
            if (cancellable.is_cancelled()) {
                finish();
                return;
            }
            let size = 0;
            try {
                size = file.query_info_finish(infoRes).get_size();
            } catch (e) {
                if (e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED)) {
                    finish();
                    return;
                }
                if (e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.NOT_FOUND)) {
                    this.#headerChecked = true;
                    writeLine(true);
                    return;
                }
                logError(e, '[alienware-suite] metrics stat failed');
                finish();
                return;
            }

            if (size === 0) {
                this.#headerChecked = true;
                writeLine(true);
                return;
            }
            if (size > MAX_BYTES) {
                rotateAndWrite();
                return;
            }
            if (!this.#headerChecked) {
                // Rotate once if an older metrics.csv used the legacy 7-column header
                // so the new file has consistent columns (suite-report.py reads both .1 and current).
                this.#headerChecked = true;
                file.read_async(GLib.PRIORITY_LOW, cancellable, (f, readRes) => {
                    let inStream;
                    try {
                        inStream = f.read_finish(readRes);
                    } catch {
                        writeLine(false);
                        return;
                    }
                    if (cancellable.is_cancelled()) {
                        inStream.close_async(GLib.PRIORITY_LOW, null, () => finish());
                        return;
                    }
                    inStream.read_bytes_async(256, GLib.PRIORITY_LOW, cancellable, (s, bytesRes) => {
                        let firstLine = '';
                        try {
                            const bytes = s.read_bytes_finish(bytesRes);
                            firstLine = DECODER.decode(bytes.get_data()).split('\n', 1)[0] + '\n';
                        } catch {}
                        s.close_async(GLib.PRIORITY_LOW, null, null);
                        if (firstLine !== METRICS_HEADER)
                            rotateAndWrite();
                        else
                            writeLine(false);
                    });
                });
                return;
            }
            writeLine(false);
        });
    }
}
