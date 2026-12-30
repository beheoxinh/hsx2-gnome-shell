// Unit tests only: transport, cancellation and persistent settings are in-process fakes.
import {DisplaySwitcher} from '../modules/alienware-gnome-customizer-manager@hsx2coder/subsystems/displays/switcher.js';
import {displayFixture} from './test-display-layout.js';

function fixture() {
    const state = displayFixture();
    const calls = [];
    let saved = '';
    const token = {cancelled: false, cancel() { this.cancelled = true; }};
    const transport = {
        createCancellable: () => token,
        async read() { calls.push(['read']); return state; },
        async apply(serial, method, plan) { calls.push(['apply', serial, method, plan]); },
    };
    const settings = {
        get_string(key) {
            if (key !== 'quick-settings-displays-extend-profile') throw new Error(key);
            return saved;
        },
        set_string(key, value) { calls.push(['save']); saved = value; return true; },
    };
    const switcher = new DisplaySwitcher(settings, transport);
    return {state, calls, token, transport, settings, switcher,
        get saved() { return saved; }, set saved(v) { saved = v; }};
}
export function run({assert, assertEqual}) {
    const reject = async fn => {
        let error;
        try { await fn(); } catch (e) { error = e; }
        assert(error instanceof Error);
        return error;
    };
    return [
        ['unit: managed switch reads fresh serial, verifies, saves Extend and requests native persistent confirmation', async () => {
            const f = fixture();
            await f.switcher.select('mirror');
            assertEqual(f.calls.map(c => c[0]).join(','), 'read,apply,save,apply');
            assertEqual(f.calls[1][1], 7);
            assertEqual(f.calls[1][2], 0);
            assertEqual(f.calls[3][2], 2);
            assertEqual(JSON.stringify(f.calls[1][3]), JSON.stringify(f.calls[3][3]));
            assertEqual(JSON.parse(f.saved).logicals[0][2], 4 / 3);
        }],
        ['unit: saved Extend survives a new switcher and returns exact native modes', async () => {
            const f = fixture();
            await f.switcher.select('mirror');
            const l = f.calls[3][3].logicals[0];
            f.state[2] = [[...l.slice(0, 5), f.state[1].map(m => m[0]), {}]];
            const next = new DisplaySwitcher(f.settings, f.transport);
            f.calls.length = 0;
            await next.select('extend');
            assertEqual(f.calls.map(c => c[0]).join(','), 'read,apply,apply');
            assertEqual(f.calls[2][3].logicals[0][5][0][1], 'native-240');
            assertEqual(f.calls[2][3].logicals[0][0], 1920);
        }],
        ['unit: invalid stored JSON falls back to current hardware, not native switch_config', async () => {
            const f = fixture();
            f.saved = '{broken';
            await f.switcher.select('mirror');
            assertEqual(f.calls.at(-1)[3].logicals[0][5][0][0], 'eDP-1');
        }],
        ['unit: verify rejection neither saves a profile nor applies or retries stale configuration', async () => {
            const f = fixture();
            f.transport.apply = async (...args) => { f.calls.push(args); throw new Error('stale serial'); };
            const error = await reject(() => f.switcher.select('mirror'));
            assertEqual(error.message, 'stale serial');
            assertEqual(f.calls.length, 2);
            assertEqual(f.saved, '');
        }],
        ['unit: read failure, unavailable modes and failed profile storage never apply a layout', async () => {
            const f = fixture();
            f.transport.read = async () => { throw new Error('denied'); };
            await reject(() => f.switcher.select('mirror'));
            assertEqual(f.calls.length, 0);
            const g = fixture();
            g.settings.set_string = () => false;
            await reject(() => g.switcher.select('mirror'));
            assertEqual(g.calls.filter(c => c[0] === 'apply').length, 1);
            const h = fixture();
            h.state[1][0][1] = [];
            await reject(() => h.switcher.select('mirror'));
            assertEqual(h.calls.length, 1);
        }],
        ['unit: failed persistent apply reports the error and retains the recoverable Extend snapshot', async () => {
            const f = fixture();
            f.transport.apply = async (serial, method) => {
                f.calls.push(['method', method]);
                if (method === 2)
                    throw new Error('hardware rejected apply');
            };
            const error = await reject(() => f.switcher.select('mirror'));
            assertEqual(error.message, 'hardware rejected apply');
            assertEqual(f.calls.filter(c => c[0] === 'method').map(c => c[1]).join(','), '0,2');
            assertEqual(JSON.parse(f.saved).logicals[0][5][0][1], 'native-240');
        }],
        ['unit: cancel while reading or verifying prevents all later effects', async () => {
            for (const phase of ['read', 'verify']) {
                const f = fixture();
                if (phase === 'read') {
                    f.transport.read = async () => { f.switcher.cancel(); return f.state; };
                } else {
                    f.transport.apply = async () => { f.calls.push(['verify']); f.switcher.cancel(); };
                }
                await f.switcher.select('mirror');
                assert(f.token.cancelled);
                assertEqual(f.saved, '');
                assert(!f.calls.some(c => c[0] === 'apply' && c[2] === 2));
            }
        }],
        ['unit: concurrent selections are ignored and an error does not poison the next request', async () => {
            const f = fixture();
            let finish;
            f.transport.read = () => new Promise(resolve => { finish = resolve; });
            const pending = f.switcher.select('mirror');
            await f.switcher.select('builtin');
            finish(f.state);
            await pending;
            assertEqual(f.calls.filter(c => c[0] === 'apply').length, 2);
            f.transport.read = async () => { throw new Error('read failure'); };
            await reject(() => f.switcher.select('mirror'));
            f.transport.read = async () => f.state;
            await f.switcher.select('builtin');
            assertEqual(f.calls.at(-1)[3].logicals[0][5][0][0], 'eDP-1');
        }],
        ['unit: hide/disable cancellation does not undo or compete with Mutter confirmation after apply was sent', async () => {
            const f = fixture();
            f.transport.apply = async (serial, method) => {
                f.calls.push(['method', method]);
                if (method === 2) {
                    f.switcher.cancel();
                    throw new Error('cancelled reply');
                }
            };
            await f.switcher.select('mirror');
            assertEqual(f.calls.filter(c => c[0] === 'method').map(c => c[1]).join(','), '0,2');
            assert(f.saved.length > 0);
        }],
    ];
}
