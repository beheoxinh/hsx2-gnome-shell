// Headless unit tests: controlled promises and in-process module fakes only.
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

function deferred() {
    let resolve, reject;
    const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
    return {promise, resolve, reject};
}

function harness() {
    const [, bytes] = Gio.File.new_for_path(`${GLib.get_current_dir()}/extension.js`).load_contents(null);
    const source = new TextDecoder().decode(bytes);
    const methods = source.slice(source.indexOf('    _enableModule(def) {'), source.indexOf('\n}\n', source.indexOf('    _enableModule(def) {')));
    const init = source.match(/this\._inFlightModules = new (Set|Map)\(\);/)[0];
    const instances = [];
    class Module {
        constructor() { this.pending = deferred(); this.disabled = 0; instances.push(this); }
        enable() { return this.pending.promise; }
        disable() { this.disabled++; }
    }
    const Suite = new Function('CLASS_REGISTRY', 'buildSubMetadata', 'log', 'logError', `return class {
        constructor() { this._loaded = new Map(); ${init} }
        ${methods}
    };`)({'unit-module': Module}, () => ({}), () => {}, () => {});
    return {suite: new Suite(), instances, def: {uuid: 'unit-module'}};
}

export function run({assert, assertEqual}) {
    return [
        ['unit: old async enable resolution cannot delete replacement module ownership', async () => {
            const {suite, instances, def} = harness();
            const old = suite._enableModule(def);
            suite._disableModule(def);
            const current = suite._enableModule(def);
            instances[0].pending.resolve();
            await old;
            assert(suite._inFlightModules.has(def.uuid), 'replacement must remain marked in flight for lock teardown');
            assertEqual(suite._loaded.get(def.uuid), instances[1]);
            instances[1].pending.resolve();
            await current;
            assertEqual(suite._inFlightModules.size, 0);
        }],
        ['unit: rejected stale async enable neither disables nor untracks replacement', async () => {
            const {suite, instances, def} = harness();
            const old = suite._enableModule(def);
            suite._disableModule(def);
            const current = suite._enableModule(def);
            instances[0].pending.reject(new Error('old failure'));
            await old;
            assert(suite._inFlightModules.has(def.uuid));
            assertEqual(instances[1].disabled, 0);
            instances[1].pending.resolve();
            await current;
        }],
        ['unit: current async rejection cleans partial instance and async marker', async () => {
            const {suite, instances, def} = harness();
            const pending = suite._enableModule(def);
            instances[0].pending.reject(new Error('current failure'));
            await pending;
            assertEqual(instances[0].disabled, 1);
            assertEqual(suite._loaded.size, 0);
            assertEqual(suite._inFlightModules.size, 0);
            suite._disableModule(def);
        }],
    ];
}
