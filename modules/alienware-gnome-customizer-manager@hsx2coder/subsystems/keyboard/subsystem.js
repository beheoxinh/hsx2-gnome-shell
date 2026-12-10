// Keyboard Shortcut: the shell side (spec §3, §5.4). Reconciles on enable,
// on a change of a keyboard-* switch or key, on a change of a setting a pass
// judges, and when the task manager key's app appears or goes. Idle cost:
// signal handlers only.

import {Turns} from '../../../../lib/turns.js';

import {KeyboardController} from './controller.js';
import {CtrlShiftSwitcher} from './ctrlShift.js';
import {KeyboardLedger, keyboardStore} from './ledger.js';
import {KEYS} from './rules.js';
import {AreaScreenshotKey} from './screenshotKey.js';
import {bindingRefs, createKeyboardBackends, readWorld, watchedKey} from './settings.js';
import {TaskManagerKey} from './taskManagerKey.js';

const OWN_PREFIX = 'keyboard-';

export class KeyboardSubsystem {
    /**
     * @param {Gio.Settings} settings the GCM settings
     * @param {{modulesDir: string}} p the folder that holds the suite's modules
     */
    constructor(settings, {modulesDir}) {
        this._settings = settings;
        this._modulesDir = modulesDir;
        this._controller = null;
        this._turns = null;
        this._opened = new Map(); // handle → {schema, path}
        this._unwatch = new Map(); // handle → stop watching
        this._refs = [];
    }

    start() {
        const base = createKeyboardBackends({modulesDir: this._modulesDir});
        const backends = {
            moduleSchemas: base.moduleSchemas,
            settings: {
                open: (schema, dir = null, path = null) => {
                    const h = base.settings.open(schema, dir, path);
                    if (h && !this._opened.has(h))
                        this._opened.set(h, {schema, path});
                    return h;
                },
            },
        };
        const s = this._settings;
        this._ctrlShift = new CtrlShiftSwitcher(s);
        this._area = new AreaScreenshotKey(s);
        this._taskManager = new TaskManagerKey(s, () => this._reconcile(false));
        this._controller = new KeyboardController({
            gcm: {
                getBoolean: k => s.get_boolean(k),
                getStrv: k => s.get_strv(k),
                getString: k => s.get_string(k),
                setString: (k, v) => s.set_string(k, v),
            },
            ledger: new KeyboardLedger({store: keyboardStore(s), backends}),
            readRefs: () => (this._refs = bindingRefs(backends)),
            readWorld: (refs, o) => readWorld(backends, refs, o),
            runtime: {ctrlShift: this._ctrlShift, screenshot: this._area, taskManager: this._taskManager},
        });
        s.connectObject('changed', (_s, key) => {
            if (key.startsWith(OWN_PREFIX) && key !== KEYS.status && key !== KEYS.snapshot)
                this._reconcile(key === KEYS.superAppGrid);
        }, this);
        this._turns = new Turns();
        this._turns.run(() => this._reconcile(true));
    }

    _reconcile(fixOverlayKey) {
        this._controller?.reconcile({fixOverlayKey})
            .then(() => this._watchOpened())
            .catch(e => logError(e, '[GCM] keyboard shortcut pass failed'));
    }

    // every settings object a pass opened, once: a change a pass judges runs
    // another pass
    _watchOpened() {
        if (!this._controller)
            return;
        for (const [h, place] of this._opened) {
            if (this._unwatch.has(h))
                continue;
            this._unwatch.set(h, h.watchAny(key => {
                if (watchedKey(place, key, this._refs))
                    this._reconcile(false);
            }));
        }
    }

    stop() {
        for (const [name, step] of [
            ['turns', () => this._turns?.cancel()],
            ['settings', () => this._settings.disconnectObject(this)],
            ['watches', () => {
                for (const stopWatch of this._unwatch.values())
                    stopWatch();
            }],
            ['controller', () => this._controller?.stop()],
            ['Ctrl+Shift', () => this._ctrlShift?.destroy()],
            ['area key', () => this._area?.destroy()],
            ['task manager key', () => this._taskManager?.destroy()],
        ]) {
            try {
                step();
            } catch (e) {
                logError(e, `[GCM] keyboard shortcut ${name} stop failed`);
            }
        }
        this._unwatch.clear();
        this._opened.clear();
        this._refs = [];
        this._turns = null;
        this._controller = null;
        this._ctrlShift = null;
        this._area = null;
        this._taskManager = null;
    }
}
