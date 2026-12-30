// One line a minute about the shell process, to find leaks and busy loops
// after the fact: tools/diag/suite-report.py reads it. Errors are not written
// here, the journal keeps them.

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

const SECONDS = 60;
// walking the whole stage costs more than the rest: one sample in ten does it
const ACTORS_EVERY = 10;
const MAX_BYTES = 1 << 20; // about twelve days, and one older file
const TICKS_PER_SECOND = 100; // USER_HZ, what /proc counts CPU time in
const HEADER = 'time,pid,rss_mb,cpu_pct,fds,actors,monitors\n';

export const metricsFile = () =>
    GLib.build_filenamev([GLib.get_user_state_dir(), 'hsx2-suite', 'metrics.csv']);

function readText(path) {
    const [, bytes] = GLib.file_get_contents(path);
    return new TextDecoder().decode(bytes);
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

export class Metrics {
    #id = 0;
    #count = 0;
    #ticks = 0;
    #at = 0;
    #file;
    #seconds;

    constructor({path = metricsFile(), seconds = SECONDS} = {}) {
        this.#file = Gio.File.new_for_path(path);
        this.#seconds = seconds;
    }

    start() {
        if (this.#id)
            return;
        GLib.mkdir_with_parents(this.#file.get_parent().get_path(), 0o700);
        this.#ticks = cpuTicks();
        this.#at = GLib.get_monotonic_time();
        this.#id = GLib.timeout_add_seconds(GLib.PRIORITY_LOW, this.#seconds, () => {
            try {
                this.#sample();
            } catch (e) {
                logError(e, '[alienware-suite] metrics stopped');
                this.#id = 0;
                return GLib.SOURCE_REMOVE;
            }
            return GLib.SOURCE_CONTINUE;
        });
    }

    stop() {
        if (this.#id)
            GLib.source_remove(this.#id);
        this.#id = 0;
    }

    #sample() {
        const ticks = cpuTicks(), at = GLib.get_monotonic_time();
        const cpu = (ticks - this.#ticks) / TICKS_PER_SECOND / ((at - this.#at) / 1e6) * 100;
        this.#ticks = ticks;
        this.#at = at;
        const rss = Number(/VmRSS:\s*(\d+)/.exec(readText('/proc/self/status'))?.[1] ?? 0) / 1024;
        const actors = this.#count++ % ACTORS_EVERY ? '' : countActors(global.stage);
        this.#append([
            GLib.DateTime.new_now_local().format('%FT%T'), new Gio.Credentials().get_unix_pid(),
            rss.toFixed(1), cpu.toFixed(2), openFiles(), actors, global.display.get_n_monitors(),
        ].join(','));
    }

    #append(row) {
        let size = 0;
        try {
            size = this.#file.query_info('standard::size', Gio.FileQueryInfoFlags.NONE, null).get_size();
            if (size > MAX_BYTES) {
                this.#file.move(Gio.File.new_for_path(`${this.#file.get_path()}.1`),
                    Gio.FileCopyFlags.OVERWRITE, null, null);
                size = 0;
            }
        } catch (e) {
            if (!e.matches(Gio.IOErrorEnum, Gio.IOErrorEnum.NOT_FOUND))
                throw e;
        }
        const bytes = new GLib.Bytes(new TextEncoder().encode(`${size ? '' : HEADER}${row}\n`));
        this.#file.append_to_async(Gio.FileCreateFlags.PRIVATE, GLib.PRIORITY_LOW, null, (file, result) => {
            try {
                const stream = file.append_to_finish(result);
                stream.write_bytes_async(bytes, GLib.PRIORITY_LOW, null, () => stream.close_async(GLib.PRIORITY_LOW, null, null));
            } catch (e) {
                logError(e, '[alienware-suite] metrics not written');
            }
        });
    }
}
