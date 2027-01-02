#!/usr/bin/env gjs
// Minimal GJS headless test runner for Alienware Suite.
// Usage: gjs -m tests/run.js [--] [test-file...]
// Export a case list from run(ctx), a tests factory, or directly as a named
// tests export or default export. Each case is [name, fn].
// Exit 0 all pass, 1 any fail.
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

const GREEN = '\x1b[32m';
const RED = '\x1b[31m';
const RESET = '\x1b[0m';

export function assert(cond, msg) {
    if (!cond)
        throw new Error(msg || 'assertion failed');
}

export function assertEqual(a, b, msg) {
    if (a !== b)
        throw new Error(`${msg || 'not equal'}: ${JSON.stringify(a)} !== ${JSON.stringify(b)}`);
}

async function runFile(file, load, log, result) {
    const mod = await load(file.get_uri());
    const path = file.get_path();
    const ctx = {assert, assertEqual};
    let cases;
    if ('run' in mod) {
        if (typeof mod.run !== 'function')
            throw new Error('run must be a function');
        cases = await mod.run(ctx);
    } else if ('tests' in mod) {
        cases = typeof mod.tests === 'function' ? await mod.tests(ctx) : mod.tests;
    } else if ('default' in mod) {
        cases = mod.default;
    } else {
        throw new Error('expected a run, tests, or default export');
    }
    if (!Array.isArray(cases) || !cases.length)
        throw new Error('expected a nonempty array of [name, fn] cases');

    for (const test of cases) {
        const [name, fn] = Array.isArray(test) ? test : [];
        const validName = typeof name === 'string' && name.length > 0;
        const label = validName ? name : '(invalid case)';
        try {
            if (!validName || test.length !== 2 || typeof fn !== 'function')
                throw new Error('expected a [name, fn] case');
            await fn();
            result.pass++;
            log(`${GREEN}PASS${RESET} ${path} :: ${label}`);
        } catch (e) {
            const message = e?.message ?? String(e);
            result.failures.push(`${path} :: ${label}: ${message}`);
            log(`${RED}FAIL${RESET} ${path} :: ${label}: ${message}`);
        }
    }
}

function discover() {
    const files = [];
    const d = Gio.File.new_for_path('tests');
    const e = d.enumerate_children('standard::name', Gio.FileQueryInfoFlags.NONE, null);
    let info;
    while ((info = e.next_file(null)))
        if (info.get_name().startsWith('test-') && info.get_name().endsWith('.js'))
            files.push('tests/' + info.get_name());
    return files;
}

export async function main(argv, load = uri => import(uri), log = print, list = discover) {
    const result = {pass: 0, failures: []};
    let files = argv[0] === '--' ? argv.slice(1) : argv;
    try {
        if (!files.length)
            files = list();
        if (!files.length)
            throw new Error('no test files found');
    } catch (e) {
        const message = e?.message ?? String(e);
        result.failures.push(`discovery: ${message}`);
        log(`${RED}FAIL${RESET} discovery: ${message}`);
    }
    for (const f of files) {
        try {
            await runFile(Gio.File.new_for_path(f), load, log, result);
        } catch (e) {
            const message = e?.message ?? String(e);
            result.failures.push(`${f}: ${message}`);
            log(`${RED}FAIL${RESET} ${f}: ${message}`);
        }
    }
    const {pass, failures} = result;
    log(`\n${pass} passed, ${failures.length} failed`);
    if (failures.length) {
        log('Failures:');
        for (const f of failures)
            log('  ' + f);
    }
    return failures.length ? 1 : 0;
}

// GJS does not set import.meta.main. Importing this file must not run or exit.
if (imports.system.programPath && Gio.File.new_for_path(imports.system.programPath).get_uri() === import.meta.url) {
    // One temp folder for the whole run, removed with all the tests put in it.
    // Set before the first GLib.get_tmp_dir(), which keeps its first answer.
    const tmp = `${GLib.getenv('TMPDIR') || '/tmp'}/alienware-tests-${GLib.uuid_string_random()}`;
    GLib.mkdir_with_parents(`${tmp}/data`, 0o700);
    GLib.setenv('TMPDIR', tmp, true);
    GLib.setenv('XDG_DATA_HOME', `${tmp}/data`, true);
    const status = await main(ARGV);
    GLib.spawn_sync(null, ['rm', '-rf', tmp], null, GLib.SpawnFlags.SEARCH_PATH, null);
    imports.system.exit(status);
}
