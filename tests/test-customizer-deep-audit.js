// Headless unit tests for deep-audit regressions in the Customizer manager.
// GIO subprocesses, settings, controllers and actors are in-process fakes;
// no session bus, polkit, pkexec/curl, shell, extension reload or GUI is used.
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

import { Optimizer } from '../modules/alienware-gnome-customizer-manager@hsx2coder/subsystems/optimize/actions.js';

const CUSTOMIZER = 'modules/alienware-gnome-customizer-manager@hsx2coder/';

function read(path) {
    const [, bytes] = Gio.File.new_for_path(`${GLib.get_current_dir()}/${path}`).load_contents(null);
    return new TextDecoder().decode(bytes);
}

function extractMethod(source, signature) {
    const start = source.indexOf(signature);
    if (start < 0)
        throw new Error(`Missing method: ${signature}`);
    let i = source.indexOf('{', source.indexOf(')', start));
    let depth = 0;
    let quote = null;
    for (; i < source.length; i++) {
        const c = source[i];
        if (quote) {
            if (c === '\\') {
                i++;
                continue;
            }
            if (c === quote)
                quote = null;
            continue;
        }
        if (c === '"' || c === "'" || c === '`') {
            quote = c;
            continue;
        }
        if (c === '/' && source[i + 1] === '/') {
            const nl = source.indexOf('\n', i);
            i = nl < 0 ? source.length : nl;
            continue;
        }
        if (c === '/' && source[i + 1] === '*') {
            const end = source.indexOf('*/', i + 2);
            i = end < 0 ? source.length : end + 1;
            continue;
        }
        if (c === '{')
            depth++;
        else if (c === '}' && --depth === 0)
            return source.slice(start, i + 1);
    }
    throw new Error(`Unclosed method: ${signature}`);
}

async function flushPromises() {
    for (let i = 0; i < 8; i++)
        await Promise.resolve();
}

function optimizerHarness() {
    let value = false;
    const writes = [];
    let stored = '';
    const settings = {
        open: () => ({
            has: () => true,
            get: () => value,
            isUserSet: () => false,
            set: async (_key, _type, next) => {
                value = next;
                writes.push(next);
            },
            reset: async () => {
                value = false;
            },
        }),
    };
    const item = {
        id: 'item',
        actions: [{
            kind: 'gsetting',
            schema: 'org.example.Test',
            key: 'flag',
            type: 'b',
            target: true,
        }],
    };
    const optimizer = new Optimizer({
        catalog: [],
        store: {
            read: () => stored,
            write: text => { stored = text; },
        },
        backends: { settings },
    });
    return { optimizer, item, writes };
}

function proxyIndicatorHarness({checkDeferred = true} = {}) {
    const source = read(`${CUSTOMIZER}subsystems/proxy/indicator.js`);
    const stop = extractMethod(source, '    stop() {');
    const runHelper = extractMethod(source, '    async #runHelper(command, payload) {');
    const checkCalls = [], helperCalls = [], notifications = [], logs = [], updates = [];
    let finishCheck = null;
    let finishHelper = null;
    class Cancellable {
        constructor() { this.cancelled = false; }
        cancel() { this.cancelled = true; }
        is_cancelled() { return this.cancelled; }
    }
    const Controller = new Function('Gio', 'Main', 'checkServer', 'runHelper',
        'activeProfile', 'profileLabel', 'logError', 'dropLockCarry', `
        return class {
            #alive = true;
            #settings = { disconnectObject() {} };
            #busy = null;
            #lastApplied = null;
            #state = 'inactive';
            #restarting = false;
            #monitor = null;
            #applyId = 0;
            #networkId = 0;
            #runCancel = null;
            constructor(updates) { this.updates = updates; }
            #updateUi() { this.updates.push(this.#busy); }
            #destroyUi() {}
            get alive() { return this.#alive; }
            get lastApplied() { return this.#lastApplied; }
            run(command, payload) { return this.#runHelper(command, payload); }
            ${stop}
            ${runHelper}
        };
    `)({ Cancellable, IOErrorEnum: { CANCELLED: 2 } },
    { sessionMode: { isLocked: false }, notifyError(...args) { notifications.push(args); } },
    (...args) => {
        checkCalls.push(args);
        if (!checkDeferred)
            return Promise.resolve(null);
        return new Promise(resolve => { finishCheck = resolve; });
    },
    (...args) => {
        helperCalls.push(args);
        return new Promise(resolve => { finishHelper = resolve; });
    },
    () => ({ active: { id: 'fake' } }),
    () => 'Fake',
    (...args) => logs.push(args),
    () => {});
    const controller = new Controller(updates);
    return { controller, checkCalls, helperCalls, notifications, logs, updates,
        finishCheck: value => finishCheck?.(value),
        finishHelper: value => finishHelper?.(value) };
}

function helperRunHarness() {
    const source = read(`${CUSTOMIZER}subsystems/proxy/helperClient.js`);
    const start = source.indexOf('const PKEXEC_DISMISSED');
    const end = source.indexOf('export function runHelper');
    const body = source.slice(start, end).replace(/^export /gm, '');
    const created = [], forced = [];
    class Subprocess {
        static new(argv, flags) {
            const proc = new Subprocess(argv, flags);
            created.push(proc);
            return proc;
        }
        constructor(argv, flags) {
            this.argv = argv;
            this.flags = flags;
            this.forced = 0;
            this.exited = false;
            this.status = -1;
        }
        communicate_utf8_async(input, cancellable) {
            this.input = input;
            return new Promise((resolve, reject) => {
                this.resolve = resolve;
                this.reject = reject;
                if (cancellable)
                    cancellable.connect(() => reject(new Error('cancelled')));
            });
        }
        get_if_exited() { return this.exited; }
        get_exit_status() { return this.status; }
        force_exit() {
            this.forced++;
            forced.push(this);
        }
        finish(stdout, stderr, status = 0) {
            this.exited = true;
            this.status = status;
            this.resolve([stdout, stderr]);
        }
    }
    const make = new Function('Gio', 'GLib', `
        ${body}
        return { run, HelperError };
    `)({ Subprocess, SubprocessFlags: { STDIN_PIPE: 1, STDOUT_PIPE: 2, STDERR_PIPE: 4 },
        IOErrorEnum: { CANCELLED: 2 } },
    { find_program_in_path: () => '/bin/bash' });
    return { run: make.run, created, forced };
}

function helperCheckHarness() {
    const source = read(`${CUSTOMIZER}subsystems/proxy/helperClient.js`);
    const start = source.indexOf('export async function testProfile');
    const body = source.slice(start).replace(/^export /gm, '');
    class HelperError extends Error {
        constructor(message, { status = -1, detail = '', cancelled = false } = {}) {
            super(message);
            this.status = status;
            this.detail = detail;
            this.cancelled = cancelled;
        }
    }
    const make = new Function('run', 'GLib', 'HelperError', `
        ${body}
        return { checkServer };
    `)(() => Promise.reject(new HelperError('Operation cancelled', { cancelled: true })),
    { find_program_in_path: () => '/usr/bin/curl' }, HelperError);
    return { checkServer: make.checkServer, HelperError };
}

function glassHarness() {
    const source = read(`${CUSTOMIZER}subsystems/glass/subsystem.js`);
    const prepare = extractMethod(source, '    #prepare(actor, {box, menu}) {');
    const restoreMarker = '    #restoreSurface(box, before, destroyed = false) {';
    const restore = source.includes(restoreMarker)
        ? extractMethod(source, restoreMarker)
        : '';
    const Glass = new Function('EFFECT', 'DIMMED_OPACITY', 'DIM_TIME', `
        return class {
            #surfaces = new Map();
            #stale = new Set();
            #chips = new Set();
            #repaint = {
                forgetCalls: [],
                follow(box) { this.followed = box; },
                forget(box, destroyed) { this.forgetCalls.push([box, destroyed]); },
            };
            #markChips() {}
            #queueChips() {}
            #tint() {}
            get repaint() { return this.#repaint; }
            prepare(actor, surface) { this.#prepare(actor, surface); }
            restore(box, before) { this.#restoreSurface(box, before); }
            surfaces() { return this.#surfaces; }
            ${restore}
            ${prepare}
        };
    `)('hsx2-glass', 150, 150);
    const glass = new Glass();
    const actor = {
        offscreen_redirect: 2,
        has_style_class_name: () => false,
    };
    const box = {
        style: 'base',
        offscreen_redirect: 1,
        _parent: actor,
        getStyleCalls: 0,
        setStyleCalls: 0,
        removeEffectCalls: 0,
        get_style() { this.getStyleCalls++; return this.style; },
        set_style(value) { this.setStyleCalls++; this.style = value; },
        get_parent() { return this._parent; },
        connectObject(signal, callback) {
            if (signal === 'destroy')
                this.destroyCallback = callback;
        },
        disconnectObject() { this.disconnected = (this.disconnected || 0) + 1; },
        remove_effect_by_name(name) {
            this.removeEffectCalls++;
            this.removedEffects = [...(this.removedEffects || []), name];
        },
    };
    const menu = {
        _setDimmed: true,
        _grid: { opacity: 255 },
        connectObject() {},
        disconnectObject() { this.disconnected = (this.disconnected || 0) + 1; },
    };
    glass.prepare(actor, { box, menu });
    return { glass, actor, box, menu };
}

export function run({ assert, assertEqual }) {
    return [
        ['unit: overlapping optimize apply on the same item is rejected and writes once', async () => {
            const h = optimizerHarness();
            const first = h.optimizer.apply(h.item);
            let secondError = null;
            try {
                await h.optimizer.apply(h.item);
            } catch (e) {
                secondError = e;
            }
            assert(secondError, 'second apply must be rejected while the first probes');
            assertEqual(secondError.message, 'This change is already in progress');
            await first;
            assertEqual(h.writes.length, 1, 'only one write may happen');
        }],
        ['unit: proxy stop cancels a pending server check and never launches the helper', async () => {
            const h = proxyIndicatorHarness({ checkDeferred: true });
            const running = h.controller.run('start', { server: { password: 'unit' } });
            assertEqual(h.checkCalls.length, 1);
            const cancellable = h.checkCalls[0][2];
            assert(cancellable, 'checkServer must receive a per-run cancellable');
            h.controller.stop();
            assert(cancellable.is_cancelled(), 'stop must cancel the server check');
            h.finishCheck(null);
            await running;
            assertEqual(h.helperCalls.length, 0);
            assertEqual(h.notifications.length, 0);
        }],
        ['unit: proxy stop cancels an in-flight helper and never records applied state', async () => {
            const h = proxyIndicatorHarness({ checkDeferred: false });
            const running = h.controller.run('start', { server: { password: 'unit' } });
            for (let i = 0; i < 8 && h.helperCalls.length === 0; i++)
                await flushPromises();
            assertEqual(h.helperCalls.length, 1);
            const cancellable = h.helperCalls[0][2];
            assert(cancellable, 'runHelper must receive a per-run cancellable');
            h.controller.stop();
            assert(cancellable.is_cancelled(), 'stop must cancel the helper operation');
            h.finishHelper();
            await running;
            assertEqual(h.controller.lastApplied, null,
                'a retired controller must not remember an applied payload');
        }],
        ['unit: cancelled helper run kills its child and reports cancellation', async () => {
            const h = helperRunHarness();
            const cancellable = new Gio.Cancellable();
            const running = h.run(['pkexec', 'helper', 'start'], '{}', cancellable);
            const settled = running.then(() => null, e => e);
            assertEqual(h.created.length, 1);
            cancellable.cancel();
            const error = await settled;
            assert(error, 'cancelled helper must reject');
            assertEqual(error.cancelled, true);
            assertEqual(h.created[0].forced, 1, 'cancelled child must be force-exited');
        }],
        ['unit: completed helper disconnects its cancel handler and is not killed later', async () => {
            const h = helperRunHarness();
            const cancellable = new Gio.Cancellable();
            const running = h.run(['pkexec', 'helper', 'start'], null, cancellable);
            const proc = h.created[0];
            proc.finish('ok\n', '');
            assertEqual(await running, 'ok\n');
            cancellable.cancel();
            assertEqual(proc.forced, 0);
        }],
        ['unit: checkServer preserves cancellation instead of reporting the server usable', async () => {
            const h = helperCheckHarness();
            const cancellable = new Gio.Cancellable();
            let error = null;
            try {
                await h.checkServer({ type: 'http', host: 'proxy.test', port: 8080 },
                    'unit', cancellable);
            } catch (e) {
                error = e;
            }
            assert(error, 'cancelled check must not resolve as null/usable');
            assertEqual(error.cancelled, true);
        }],
        ['unit: destroyed glass popup skips sticky box mutations and still cleans up menu and repaint', () => {
            const h = glassHarness();
            const before = h.glass.surfaces().get(h.box);
            assert(before, 'surface prepared');
            before.applied = 'glass-style';
            h.box.style = 'glass-style';
            h.menu._grid.opacity = 150;
            const getCallsBefore = h.box.getStyleCalls;
            h.box.destroyCallback();
            assertEqual(h.glass.surfaces().has(h.box), false);
            assertEqual(h.box.style, 'glass-style',
                'destroyed box style must not be read or overwritten');
            assertEqual(h.box.getStyleCalls, getCallsBefore,
                'destroyed box get_style must not be called');
            assertEqual(h.box.setStyleCalls, 0, 'destroyed box set_style must not be called');
            assertEqual(h.box.removeEffectCalls, 0,
                'destroyed box effect must not be removed');
            assertEqual((h.box.removedEffects || []).length, 0);
            assertEqual(h.box.offscreen_redirect, 1, 'box redirect must be restored');
            assertEqual(h.actor.offscreen_redirect, 2, 'parent redirect must be restored');
            assertEqual(h.glass.repaint.forgetCalls.length, 1, 'repaint forget must run');
            assertEqual(h.glass.repaint.forgetCalls[0][0], h.box);
            assertEqual(h.glass.repaint.forgetCalls[0][1], true,
                'destroy path must tell repaint not to touch the dying box');
            assertEqual(h.menu.disconnected > 0, true, 'menu handlers must be disconnected');
            assertEqual(Object.hasOwn(h.menu, '_setDimmed'), false,
                'GNOME dimmed method must be restored on destroy');
            assertEqual(h.menu._grid.opacity, 255);
        }],
        ['unit: live glass popup restore still restores effect, style and dimmed override', () => {
            const h = glassHarness();
            const before = h.glass.surfaces().get(h.box);
            assert(before, 'surface prepared');
            before.applied = 'glass-style';
            h.box.style = 'glass-style';
            h.menu._grid.opacity = 150;
            const getCallsBefore = h.box.getStyleCalls;
            h.glass.restore(h.box, before);
            assertEqual(h.box.style, 'base', 'live box style must be restored');
            assertEqual(h.box.getStyleCalls, getCallsBefore + 1,
                'live box style must be read before restoring');
            assertEqual(h.box.setStyleCalls, 1, 'live box style must be reset');
            assertEqual(h.box.removeEffectCalls, 1, 'live blur effect must be removed');
            assert((h.box.removedEffects || []).includes('hsx2-glass'),
                'blur effect name must be removed');
            assertEqual(h.box.offscreen_redirect, 1, 'box redirect must be restored');
            assertEqual(h.actor.offscreen_redirect, 2, 'parent redirect must be restored');
            assertEqual(h.glass.repaint.forgetCalls.length, 1, 'repaint forget must run');
            assertEqual(h.glass.repaint.forgetCalls[0][0], h.box);
            assertEqual(h.glass.repaint.forgetCalls[0][1], false,
                'live restore lets repaint remove the effect');
            assertEqual(h.menu.disconnected > 0, true, 'menu handlers must be disconnected');
            assertEqual(Object.hasOwn(h.menu, '_setDimmed'), false,
                'GNOME dimmed method must be restored');
            assertEqual(h.menu._grid.opacity, 255);
        }],
    ];
}
