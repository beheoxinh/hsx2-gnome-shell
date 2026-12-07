// Diagnostic profiler for login & screen-unlock frame stalls and uiGroup restyles.
//
// Looking Glass (Alt+F2 -> lg -> Evaluator):
//   (await import('file:///home/alienware/.local/share/gnome-shell/extensions/alienware-hsx2coder-gnome@hsx2coder.github.com/tools/diag/unlock-profile.js')).start()
// Stop:
//   (await import('file:///home/alienware/.local/share/gnome-shell/extensions/alienware-hsx2coder-gnome@hsx2coder.github.com/tools/diag/unlock-profile.js')).stop()
// Read:
//   journalctl --user -b -o short-precise | grep '\[UPROF\]'

import GLib from 'gi://GLib';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

const SUITE_UUID = 'alienware-hsx2coder-gnome@hsx2coder.github.com';
const FRAME_TICK_MS = 16;
const STALL_REPORT_MS = 24;

let state = null;

function ulog(msg) {
    console.log(`[UPROF] ${msg}`);
}

function connect(obj, signal, fn) {
    if (!obj)
        return;
    const id = obj.connect(signal, fn);
    state.handlers.push([obj, id]);
}

export function start() {
    if (state) {
        ulog('already running');
        return 'already running';
    }
    state = {
        handlers: [],
        probeId: 0,
        lastTickUs: GLib.get_monotonic_time(),
        restyleCount: 0,
        probingUntilUs: 0,
    };

    const armWindow = (label, ms = 4000) => {
        state.restyleCount = 0;
        state.probingUntilUs = GLib.get_monotonic_time() + ms * 1000;
        state.lastTickUs = GLib.get_monotonic_time();
        ulog(`${label} window start`);
        if (state.probeId)
            return;
        state.probeId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, FRAME_TICK_MS, () => {
            if (!state)
                return GLib.SOURCE_REMOVE;
            const now = GLib.get_monotonic_time();
            const gapMs = (now - state.lastTickUs) / 1000;
            state.lastTickUs = now;
            if (now >= state.probingUntilUs) {
                state.probeId = 0;
                return GLib.SOURCE_REMOVE;
            }
            if (gapMs > STALL_REPORT_MS)
                ulog(`main-loop gap=${gapMs.toFixed(1)}ms`);
            return GLib.SOURCE_CONTINUE;
        });
    };

    connect(Main.layoutManager, 'startup-complete', () => {
        ulog(`startup-complete (restyles=${state.restyleCount})`);
    });

    connect(Main.layoutManager.uiGroup, 'style-changed', () => {
        state.restyleCount++;
        if (GLib.get_monotonic_time() < state.probingUntilUs)
            ulog(`uiGroup style-changed #${state.restyleCount}`);
    });

    if (Main.screenShield) {
        connect(Main.screenShield, 'locked-changed', () => {
            ulog(`screenShield locked=${Main.screenShield.locked}`);
            if (!Main.screenShield.locked)
                armWindow('unlock');
        });
        connect(Main.screenShield, 'active-changed', () => {
            ulog(`screenShield active=${Main.screenShield.active}`);
        });
    }

    connect(Main.extensionManager, 'extension-state-changed', (_m, ext) => {
        if (ext.uuid === SUITE_UUID)
            ulog(`suite state=${ext.state}`);
    });

    armWindow('start');
    ulog('unlock profiler started');
    return 'unlock profiler started';
}

export function stop() {
    if (!state)
        return 'not running';
    if (state.probeId)
        GLib.source_remove(state.probeId);
    for (const [obj, id] of state.handlers) {
        try {
            obj.disconnect(id);
        } catch {}
    }
    state = null;
    ulog('unlock profiler stopped');
    return 'unlock profiler stopped';
}
