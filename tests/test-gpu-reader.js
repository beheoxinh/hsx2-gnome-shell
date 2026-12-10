// GPU readout: one long-lived gpu_reader.sh answers every refresh, so the
// shell never forks per tick. A stub nvidia-smi on PATH plays every case: an
// answer, an error, a hang (ended by timeout(1)), invalid UTF-8, output with
// no final newline, a command that reads stdin, a reader killed mid-request.
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

import {GpuReader} from '../modules/alienware-topbar@hsx2coder/subsystems/system-monitor/gpuReader.js';

const ROOT = Gio.File.new_for_uri(import.meta.url).get_parent().get_parent();
const SM = ROOT.resolve_relative_path('modules/alienware-topbar@hsx2coder/subsystems/system-monitor');
const SCRIPT = SM.get_child('gpu_reader.sh').get_path();

function assert(cond, msg) {
    if (!cond)
        throw new Error(msg);
}

function eq(a, b, msg) {
    if (JSON.stringify(a) !== JSON.stringify(b))
        throw new Error(`${msg}: ${JSON.stringify(a)} !== ${JSON.stringify(b)}`);
}

const STUB = `#!/bin/sh
case "$(cat "$GPU_STUB_MODE" 2>/dev/null)" in
  ok)    echo "8192, 1024, 37" ;;
  fail)  echo "NVIDIA-SMI has failed"; exit 9 ;;
  slow)  sleep 30 ;;
  bytes) printf 'caf\\303\\251 \\377\\376 ok\\n' ;;
  nonl)  printf '1, 2, 3' ;;
  stdin) cat; echo "read stdin" ;;
esac
`;

let tmp = null;

function stubDir() {
    if (tmp)
        return tmp;
    tmp = GLib.dir_make_tmp('gpu-reader-XXXXXX');
    GLib.mkdir_with_parents(`${tmp}/bin`, 0o755);
    GLib.file_set_contents(`${tmp}/bin/nvidia-smi`, STUB);
    GLib.chmod(`${tmp}/bin/nvidia-smi`, 0o755);
    return tmp;
}

function setMode(mode) {
    GLib.file_set_contents(`${stubDir()}/mode`, mode);
}

function newReader() {
    const dir = stubDir();
    const launcher = new Gio.SubprocessLauncher({flags: Gio.SubprocessFlags.NONE});
    launcher.setenv('PATH', `${dir}/bin:${GLib.getenv('PATH')}`, true);
    launcher.setenv('GPU_STUB_MODE', `${dir}/mode`, true);
    launcher.setenv('GPU_READER_TIMEOUT', '1', true);
    return new GpuReader(SCRIPT, launcher);
}

function later(ms, fn) {
    return GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => {
        fn();
        return GLib.SOURCE_REMOVE;
    });
}

/** One request, resolved with {output, ok}; rejects when refused or late. */
function ask(reader, mode, ms = 5000) {
    return new Promise((resolve, reject) => {
        let timer = 0;
        const sent = reader.request(mode, (output, ok) => {
            if (timer)
                GLib.source_remove(timer);
            timer = 0;
            resolve({output, ok});
        });
        if (!sent) {
            reject(new Error(`request(${mode}) refused`));
            return;
        }
        timer = later(ms, () => {
            timer = 0;
            reject(new Error(`no answer to ${mode} within ${ms} ms`));
        });
    });
}

/** Resolves once cond() holds; rejects after ms. */
function until(cond, ms, what) {
    return new Promise((resolve, reject) => {
        const start = GLib.get_monotonic_time();
        const tick = () => {
            if (cond()) {
                resolve();
                return GLib.SOURCE_REMOVE;
            }
            if (GLib.get_monotonic_time() - start > ms * 1000) {
                reject(new Error(`timed out waiting for ${what}`));
                return GLib.SOURCE_REMOVE;
            }
            return GLib.SOURCE_CONTINUE;
        };
        GLib.timeout_add(GLib.PRIORITY_DEFAULT, 10, tick);
    });
}

const pidOf = reader => reader._proc.get_identifier();

export default [
    ['answers with the command output and its status, from one process', async () => {
        setMode('ok');
        const reader = newReader();
        try {
            const pid = pidOf(reader);
            for (let i = 0; i < 3; i++) {
                const {output, ok} = await ask(reader, 'nvidia');
                eq([output, ok], ['8192, 1024, 37', true], `answer ${i}`);
            }
            eq(pidOf(reader), pid, 'no new process per request');
            assert(reader.alive, 'still alive');
        } finally {
            reader.close();
        }
    }],
    ['probe runs gpu_usage.sh, which tags the backend', async () => {
        setMode('ok');
        const reader = newReader();
        try {
            const {output, ok} = await ask(reader, 'probe');
            eq([output, ok], ['8192\n1024\n37\nnvidia', true], 'probe');
        } finally {
            reader.close();
        }
    }],
    ['one request at a time: a second one is refused, not stacked', async () => {
        setMode('ok');
        const reader = newReader();
        try {
            const first = ask(reader, 'nvidia');
            assert(reader.busySince > 0, 'busy while a request is out');
            let called = false;
            eq(reader.request('nvidia', () => {
                called = true;
            }), false, 'second request refused');
            await first;
            eq(reader.busySince, 0, 'idle after the answer');
            assert(!called, 'a refused request never calls back');
            eq((await ask(reader, 'nvidia')).ok, true, 'the next request works');
        } finally {
            reader.close();
        }
    }],
    ['a failing command answers ok=false and the reader lives on', async () => {
        setMode('fail');
        const reader = newReader();
        try {
            const {output, ok} = await ask(reader, 'nvidia');
            eq([output, ok], ['NVIDIA-SMI has failed', false], 'failure');
            setMode('ok');
            eq((await ask(reader, 'nvidia')).ok, true, 'next request');
        } finally {
            reader.close();
        }
    }],
    ['a wedged command is ended by timeout(1) and answers ok=false', async () => {
        setMode('slow');
        const reader = newReader();
        try {
            const t0 = GLib.get_monotonic_time();
            const {ok} = await ask(reader, 'nvidia', 8000);
            const ms = (GLib.get_monotonic_time() - t0) / 1000;
            eq(ok, false, 'status 124 is a failure');
            assert(ms < 4000, `answered after ${Math.round(ms)} ms`);
            setMode('ok');
            eq((await ask(reader, 'nvidia')).ok, true, 'reader still answers');
        } finally {
            reader.close();
        }
    }],
    ['invalid UTF-8 output does not end the reader', async () => {
        setMode('bytes');
        const reader = newReader();
        try {
            const {output, ok} = await ask(reader, 'nvidia');
            assert(ok && output.startsWith('café') && output.endsWith(' ok'), `decoded: ${JSON.stringify(output)}`);
            assert(reader.alive, 'alive');
            setMode('ok');
            eq((await ask(reader, 'nvidia')).output, '8192, 1024, 37', 'next request');
        } finally {
            reader.close();
        }
    }],
    ['output without a final newline is still split from the end mark', async () => {
        setMode('nonl');
        const reader = newReader();
        try {
            eq(await ask(reader, 'nvidia'), {output: '1, 2, 3', ok: true}, 'answer');
        } finally {
            reader.close();
        }
    }],
    ['a command that reads stdin cannot eat later requests', async () => {
        setMode('stdin');
        const reader = newReader();
        try {
            eq(await ask(reader, 'nvidia'), {output: 'read stdin', ok: true}, 'stdin is /dev/null');
            setMode('ok');
            eq((await ask(reader, 'nvidia')).ok, true, 'next request');
        } finally {
            reader.close();
        }
    }],
    ['an unknown mode answers ok=false', async () => {
        const reader = newReader();
        try {
            eq(await ask(reader, 'bogus'), {output: '', ok: false}, 'answer');
        } finally {
            reader.close();
        }
    }],
    ['close() with a request out answers (null, false) once and ends the process', async () => {
        setMode('slow');
        const reader = newReader();
        const answers = [];
        assert(reader.request('nvidia', (output, ok) => answers.push([output, ok])), 'sent');
        reader.close();
        eq(answers, [[null, false]], 'answered at once');
        reader.close();
        eq(reader.request('nvidia', () => answers.push('late')), false, 'closed reader refuses');
        await until(() => pidOf(reader) === null, 3000, 'the process to exit');
        eq(answers.length, 1, 'answered once');
        assert(!reader.alive, 'not alive');
    }],
    ['a reader killed mid-request answers (null, false) and reports dead', async () => {
        setMode('slow');
        const reader = newReader();
        const answers = [];
        assert(reader.request('nvidia', (output, ok) => answers.push([output, ok])), 'sent');
        await until(() => true, 0, 'a turn');
        reader._proc.send_signal(9);
        await until(() => answers.length > 0, 3000, 'the answer');
        eq(answers, [[null, false]], 'answer');
        assert(!reader.alive, 'not alive');
    }],
    ['the script exits on EOF, so it cannot outlive the shell', async () => {
        const proc = Gio.Subprocess.new(['/usr/bin/env', 'bash', SCRIPT],
            Gio.SubprocessFlags.STDIN_PIPE | Gio.SubprocessFlags.STDOUT_SILENCE);
        proc.get_stdin_pipe().close(null);
        let done = false;
        proc.wait_async(null, (p, res) => {
            p.wait_finish(res);
            done = true;
        });
        await until(() => done, 3000, 'exit after EOF');
        assert(proc.get_if_exited() && proc.get_exit_status() === 0, 'clean exit');
    }],
    ['the GPU element spawns nothing per refresh', () => {
        const [, bytes] = SM.get_child('extension.js').load_contents(null);
        const src = new TextDecoder().decode(bytes);
        const start = src.indexOf('const Gpu = class');
        assert(start > 0, 'Gpu element found');
        const next = src.slice(start + 1).search(/\nconst \w+ = class /);
        const gpu = src.slice(start, next < 0 ? undefined : start + 1 + next);
        assert(!/Gio\.Subprocess|spawn_|spawnv|communicate/.test(gpu), 'no spawn in the Gpu element');
        assert(/new GpuReader\(/.test(gpu), 'uses the long-lived reader');
        // a lock must keep the idle reader (no spawn on unlock)
        assert(/isLocked\)|isLockAnimating\(\)/.test(gpu), 'reader kept across a lock');
    }],
    ['clean up the stub', () => {
        if (tmp) {
            for (const f of ['bin/nvidia-smi', 'mode'])
                GLib.unlink(`${tmp}/${f}`);
            GLib.rmdir(`${tmp}/bin`);
            GLib.rmdir(tmp);
            tmp = null;
        }
    }],
];
