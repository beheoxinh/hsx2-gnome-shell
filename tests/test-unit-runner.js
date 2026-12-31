// Unit: execute the runner's functions with in-memory module namespaces.
// Loading this test from run.js and statically importing it back would wait
// for the entry module's top-level await (which is running these tests).
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

const [, bytes] = GLib.file_get_contents(`${GLib.get_current_dir()}/tests/run.js`);
const source = new TextDecoder().decode(bytes);
const logic = source.slice(source.indexOf('const GREEN'), source.indexOf('// GJS does not set'));
const main = new Function('Gio', `${logic.replace(/^export /gm, '')}\nreturn main;`)(Gio);

async function check(modules, separator = false, files = modules.map((_, i) => `tests/test-fake-${i}.js`)) {
    const loaded = [], lines = [];
    const status = await main(separator ? ['--', ...files] : files, path => {
        loaded.push(path);
        return modules[loaded.length - 1];
    }, line => lines.push(line));
    return {status, loaded, output: lines.join('\n')};
}

export function run({assert, assertEqual}) {
    return [
        ['unit: both CLI forms keep the first file and execute every supported entry point', async () => {
            for (const separator of [false, true]) {
                const seen = [];
                const cases = label => [[label, async () => { await Promise.resolve(); seen.push(label); }]];
                const {status, loaded, output} = await check([
                    {tests: cases('array')},
                    {tests: () => cases('sync')},
                    {tests: async () => cases('async')},
                    {default: cases('default')},
                    {run: async ({assertEqual: equal}) => { equal(1, 1); return cases('run'); }},
                ], separator);
                assert(loaded[0].endsWith('/tests/test-fake-0.js'), 'do not discard argv[0]');
                assertEqual(seen.join(','), 'array,sync,async,default,run');
                assertEqual(status, 0, output);
                assert(output.includes('5 passed, 0 failed'));
            }
        }],
        ['unit: relative and absolute arguments pass the same canonical URI to the loader', async () => {
            const rel = 'tests/../tests/test-file #1.js';
            const abs = `${GLib.get_current_dir()}/tests/test-file #1.js`;
            const expected = Gio.File.new_for_path(abs).get_uri();
            for (const separator of [false, true]) {
                const mod = {default: [['runs', () => {}]]};
                const {status, loaded, output} = await check([mod, mod], separator, [rel, abs]);
                assertEqual(status, 0, output);
                assertEqual(loaded.join(','), `${expected},${expected}`);
            }
        }],
        ['unit: unsupported, empty and malformed modules cannot produce a pass', async () => {
            for (const mod of [{}, {tests: []}, {default: []}, {run: () => []}, {tests: () => {}},
                {run: () => {}}, {run: true}, {tests: class Invalid {}}, {run: () => false}, {default: 'bad'},
                {tests: [['broken', null]]}]) {
                const {status, output} = await check([mod]);
                assertEqual(status, 1, output);
                assert(output.includes('test-fake-0.js') && output.includes('0 passed, 1 failed'), output);
            }
        }],
        ['unit: a setup assertion without returned cases cannot produce a pass', async () => {
            const {status, output} = await check([{run: async ({assert: ok}) => {
                ok(true, 'setup was initialized');
            }}]);
            assertEqual(status, 1, output);
            assert(output.includes('0 passed, 1 failed'), output);
        }],
        ['unit: an empty discovery is a failure, not a green 0/0', async () => {
            const output = [];
            const status = await main([], null, line => output.push(line), () => []);
            assertEqual(status, 1);
            assert(output.join('\n').includes('0 passed, 1 failed'));
        }],
        ['unit: a loader failure is reported for its path and the next module runs', async () => {
            const lines = [];
            const files = ['tests/missing.js', 'tests/present.js'];
            const status = await main(files, uri => {
                if (uri.endsWith('/missing.js'))
                    throw new Error('cannot import fixture');
                return {default: [['after load failure', () => {}]]};
            }, line => lines.push(line));
            const output = lines.join('\n');
            assertEqual(status, 1, output);
            assert(output.includes('tests/missing.js: cannot import fixture'), output);
            assert(output.includes('after load failure') && output.includes('1 passed, 1 failed'), output);
        }],
        ['unit: rejected factories, setup assertions and cases fail without skipping later cases', async () => {
            const {status, output} = await check([
                {tests: async () => { throw new Error('factory error'); }},
                {run: async ({assert: ok}) => ok(false, 'inline error')},
                {default: [['broken', async () => { throw new Error('async error'); }], ['later', () => {}]]},
            ]);
            assertEqual(status, 1, output);
            for (const message of ['factory error', 'inline error', 'broken: async error', 'later', '1 passed, 3 failed'])
                assert(output.includes(message), output);
        }],
    ];
}
