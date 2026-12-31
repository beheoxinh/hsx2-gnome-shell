// Headless unit tests: lifecycle and proxy helper dependencies are in-process
// fakes. No server, keyring, polkit, service, GUI or settings backend is used.
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

function harness({problem = null, error = null, deferred = true} = {}) {
    const path = `${GLib.get_current_dir()}/modules/alienware-gnome-customizer-manager@hsx2coder/subsystems/proxy/indicator.js`;
    const [, bytes] = Gio.File.new_for_path(path).load_contents(null);
    const source = new TextDecoder().decode(bytes);
    const start = source.indexOf('    async #runHelper(command, payload) {');
    if (start < 0)
        throw new Error('Proxy runHelper not found');
    const method = source.slice(start, source.lastIndexOf('\n}'));
    let finish;
    const checked = deferred ? new Promise(resolve => { finish = resolve; }) : Promise.resolve(problem);
    const calls = [], notifications = [], updates = [], logs = [];
    class Cancellable {
        constructor() { this.cancelled = false; }
        cancel() { this.cancelled = true; }
        is_cancelled() { return this.cancelled; }
    }
    const Controller = new Function('Gio', 'checkServer', 'runHelper', 'activeProfile', 'profileLabel', 'Main', 'logError', `
        return class {
            #alive = true; #settings = {}; #busy = null; #lastApplied = null;
            #runCancel = null;
            #updateUi() { this.updates.push(this.#busy); }
            constructor(updates) { this.updates = updates; }
            stop() {
                this.#alive = false;
                this.#runCancel?.cancel();
                this.#runCancel = null;
            }
            run(command, payload) { return this.#runHelper(command, payload); }
            ${method}
        };`)({Cancellable, IOErrorEnum: {CANCELLED: 2}},
        () => checked, async (...args) => { calls.push(args); if (error) throw error; },
        () => ({active: {id: 'fake'}}), () => 'Fake',
        {notifyError(...args) { notifications.push(args); }}, (...args) => logs.push(args));
    return {controller: new Controller(updates), calls, notifications, updates, logs, finish};
}

export function run({assertEqual}) {
    const payload = {server: {password: 'unit-test-placeholder'}};
    return [
        ['unit: proxy stopped during server check cannot launch helper or update retired UI', async () => {
            const h = harness();
            const running = h.controller.run('start', payload);
            h.controller.stop();
            h.finish(null);
            await running;
            assertEqual(h.calls.length, 0);
            assertEqual(h.updates.length, 1, 'no UI update after stop');
            assertEqual(h.notifications.length, 0);
        }],
        ['unit: live proxy starts once after server check succeeds', async () => {
            const h = harness();
            const running = h.controller.run('start', payload);
            h.finish(null);
            await running;
            assertEqual(h.calls.length, 1);
            assertEqual(h.calls[0][0], 'start');
            assertEqual(h.calls[0][1], payload);
        }],
        ['unit: failed server check reports only while live and never launches helper', async () => {
            for (const stopped of [false, true]) {
                const h = harness();
                const running = h.controller.run('start', payload);
                if (stopped) h.controller.stop();
                h.finish('unreachable');
                await running;
                assertEqual(h.calls.length, 0);
                assertEqual(h.notifications.length, stopped ? 0 : 1);
            }
        }],
        ['unit: helper errors notify live controller but cancelled operations remain quiet', async () => {
            for (const cancelled of [false, true]) {
                const h = harness({deferred: false, error: {message: 'test', cancelled}});
                await h.controller.run('apply', payload);
                assertEqual(h.calls.length, 1);
                assertEqual(h.notifications.length, cancelled ? 0 : 1);
                assertEqual(h.logs.length, cancelled ? 0 : 1);
            }
        }],
    ];
}
