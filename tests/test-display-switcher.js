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
        async apply(serial, method, plan) {
            calls.push(['apply', serial, method, plan]);
            if (method !== 2) return;
            state[2] = plan.logicals.map(l => [...l.slice(0,5),
                l[5].map(([c]) => state[1].find(m=>m[0][0]===c)[0]), {}]);
            state[1].forEach(m=>m[1].forEach(mode=>{
                mode[6]['is-current']=plan.logicals.some(l=>l[5].some(e=>e[0]===m[0][0]&&e[1]===mode[0]));
            }));
        },
        watchConfirmation: () => ({reject() {}, stop() {}}),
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
            assertEqual(f.calls.map(c => c[0]).join(','), 'read,apply,save,apply,read');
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
            assertEqual(f.calls.map(c => c[0]).join(','), 'read,apply,apply,read');
            assertEqual(f.calls[2][3].logicals[0][5][0][1], 'native-240');
            assertEqual(f.calls[2][3].logicals[0][0], 1920);
        }],
        ['unit: each switch snapshots the latest arrangement and restores x/y after single-output modes', async () => {
            const f = fixture();
            for (const positions of [
                [[0, 0], [1920, 120]], [[240, 1080], [0, 0]],
                [[0, 0], [240, 1200]], [[1920, 120], [0, 0]],
            ]) {
                // Simulate rearrangement in GNOME Settings while in Extend.
                f.state[2] = displayFixture()[2];
                f.state[2].forEach((l, i) => { [l[0], l[1]] = positions[i]; });
                await f.switcher.select({connector:'HDMI-1',enabled:false});
                assertEqual(JSON.stringify(JSON.parse(f.saved).logicals.map(l => l.slice(0, 2))),
                    JSON.stringify(positions));
                // A disabled output has no is-current mode until reactivated.
                f.state[2] = [f.state[2][0]];
                f.state[2][0][0] = 0; f.state[2][0][1] = 0;
                f.state[1][0][1][0][6]['is-current'] = false;
                await f.switcher.select({connector:'HDMI-1',enabled:true});
                const plan = f.calls.filter(c=>c[0]==='apply').at(-1)[3];
                assertEqual(JSON.stringify(plan.logicals.map(l => l.slice(0, 2))), JSON.stringify(positions));
                f.state[1][0][1][0][6]['is-current'] = true;
            }
        }],
        ['unit: a renamed inactive mode does not reset saved placement during a complete mode round trip', async () => {
            const f = fixture();
            f.state[2][0][0] = 240; f.state[2][0][1] = 1080;
            await f.switcher.select({connector:'HDMI-1',enabled:false});
            f.state[2] = [[0, 0, 4 / 3, 0, true, [f.state[1][1][0]], {}]];
            f.state[1][0][1][0][0] = '1080-59.94';
            f.state[1][0][1][0][6]['is-current'] = false;
            await f.switcher.select({connector:'HDMI-1',enabled:true});
            const plan = f.calls.filter(c=>c[0]==='apply').at(-1)[3];
            assertEqual(JSON.stringify(plan.logicals.map(l => l.slice(0, 2))), '[[240,1080],[0,0]]');
            assertEqual(plan.logicals[1][5][0][1], '1080-59.94');
        }],
        ['unit: subset gaps are compacted but Mutter rejection still aborts without persistent apply', async () => {
            const f = fixture();
            const third = ['DP-2', 'Vendor', 'Panel', 'Third'];
            f.state[1].push([third, [['720', 1280, 720, 60, 1, [1],
                {'is-current': true, 'is-preferred': true}]], {}]);
            f.state[2][0][0] = 1920;
            f.state[2][1][0] = 0;
            f.state[2].push([3840, 0, 1, 0, false, [third], {}]);
            f.transport.apply = async (serial, method, plan) => {
                f.calls.push(['apply', serial, method, plan]);
                if (method === 0)
                    throw new Error('Logical monitors must be adjacent');
            };
            const error = await reject(() => f.switcher.select({connector:'eDP-1',enabled:false}));
            assertEqual(error.message, 'Logical monitors must be adjacent');
            const calls = f.calls.filter(c => c[0] === 'apply');
            assertEqual(calls.length, 1);
            assertEqual(JSON.stringify(calls[0][3].logicals.map(l => l.slice(0, 2))), '[[0,0],[1920,0]]');
            assertEqual(f.saved, '');
        }],
        ['unit: observing GNOME arrangement changes saves current x/y without applying or verifying anything', async () => {
            const f = fixture();
            await f.switcher.rememberLayout();
            assertEqual(f.calls.map(c => c[0]).join(','), 'read,save');
            f.state[2][0][0] = 240; f.state[2][0][1] = 1080;
            await f.switcher.rememberLayout();
            assertEqual(JSON.stringify(JSON.parse(f.saved).logicals.map(l => l.slice(0, 2))),
                '[[240,1080],[0,0]]');
            f.calls.length = 0;
            await f.switcher.rememberLayout();
            assertEqual(f.calls.map(c => c[0]).join(','), 'read');
            f.state[2] = [f.state[2][0]];
            const saved = f.saved;
            await f.switcher.rememberLayout();
            assertEqual(f.saved, saved);
            assert(!f.calls.some(c => c[0] === 'apply'));
        }],
        ['unit: stale passive reads cannot overwrite newer arrangement snapshots', async () => {
            const f = fixture();
            const tokens = [];
            f.transport.createCancellable = () => {
                const token = {cancelled: false, cancel() { this.cancelled = true; }};
                tokens.push(token);
                return token;
            };
            const replies = [];
            f.transport.read = () => new Promise(resolve => replies.push(resolve));
            const stale = f.switcher.rememberLayout();
            const latest = f.switcher.rememberLayout();
            const next = displayFixture();
            next[2][0][0] = 240; next[2][0][1] = 1080;
            replies[1](next);
            await latest;
            replies[0](f.state);
            await stale;
            assert(tokens[0].cancelled);
            assertEqual(JSON.parse(f.saved).logicals[0][1], 1080);
            const pending = f.switcher.rememberLayout();
            f.switcher.cancel();
            replies[2](f.state);
            await pending;
            assert(tokens[2].cancelled);
            assertEqual(JSON.parse(f.saved).logicals[0][1], 1080);
        }],
        ['unit: switch cancels a pending passive read and ignores observation during its own apply', async () => {
            const f = fixture();
            const replies = [];
            let reads = 0;
            f.transport.read = () => {
                reads++;
                return new Promise(resolve => replies.push(resolve));
            };
            const observing = f.switcher.rememberLayout();
            const switching = f.switcher.select('mirror');
            await f.switcher.rememberLayout();
            assertEqual(reads, 2);
            replies[1](f.state);
            f.transport.read = async () => f.state;
            await switching;
            const saved = f.saved;
            const stale = displayFixture();
            stale[2][0][1] = 240;
            replies[0](stale);
            await observing;
            assertEqual(f.saved, saved);
            assertEqual(f.calls.filter(c => c[0] === 'apply').length, 2);
        }],
        ['unit: passive read and storage errors are surfaced, cancelled failures are suppressed', async () => {
            const f = fixture();
            f.transport.read = async () => { throw new Error('read denied'); };
            assertEqual((await reject(() => f.switcher.rememberLayout())).message, 'read denied');
            f.transport.read = async () => f.state;
            f.settings.set_string = () => false;
            assert((await reject(() => f.switcher.rememberLayout())).message.includes('Cannot save'));
            f.transport.read = async () => { f.switcher.cancel(); throw new Error('cancelled'); };
            await f.switcher.rememberLayout();
            assertEqual(f.calls.length, 0);
        }],
        ['unit: invalid stored JSON falls back to current hardware, not native switch_config', async () => {
            const f = fixture();
            f.saved = '{broken';
            await f.switcher.select('mirror');
            assertEqual(f.calls.filter(c=>c[0]==='apply').at(-1)[3].logicals[0][5][0][0], 'eDP-1');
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
            await f.switcher.select({connector:'HDMI-1',enabled:false});
            finish(f.state);
            f.transport.read = async () => f.state;
            await pending;
            assertEqual(f.calls.filter(c => c[0] === 'apply').length, 2);
            f.transport.read = async () => { throw new Error('read failure'); };
            await reject(() => f.switcher.select('mirror'));
            f.transport.read = async () => f.state;
            await f.switcher.select({connector:'HDMI-1',enabled:false});
            assertEqual(f.calls.filter(c=>c[0]==='apply').at(-1)[3].logicals[0][5][0][0], 'eDP-1');
        }],
        ['unit: hide/disable cancellation rejects only its native confirmation after apply was sent', async () => {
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
