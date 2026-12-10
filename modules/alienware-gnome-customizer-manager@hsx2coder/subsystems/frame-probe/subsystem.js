/**
 * Frame probe subsystem: wires the request controller and the frame recorder
 * to the shell (stage, event sources, notifications, GLib timers).
 *
 * Idle cost is one settings handler: the recorder connects nothing outside a
 * measurement.
 */
import GLib from 'gi://GLib';
import Mtk from 'gi://Mtk';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as Config from 'resource:///org/gnome/shell/misc/config.js';

import {FrameProbeController} from './controller.js';
import {FrameRecorder} from './recorder.js';

const DEFAULT_TIMERS = Object.freeze({
    add: (ms, fn) => GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, fn),
    remove: id => GLib.source_remove(id),
    /** one-shot, may outlive stop(): only the run cut by disable is saved here */
    idle: fn => GLib.idle_add(GLib.PRIORITY_LOW, fn),
});

/** connector, display name, refresh rate and scale of a stage view */
export function describeView(view) {
    // get_layout() fills a caller-owned rectangle (Clutter 18: IN pointer)
    const rect = new Mtk.Rectangle();
    view.get_layout(rect);
    const refreshHz = view.get_refresh_rate();
    const scale = view.get_scale();
    const fallback = `${rect.x},${rect.y}`;
    let connector = fallback, name = fallback;
    const index = Main.layoutManager.monitors.findIndex(m => m.x === rect.x && m.y === rect.y);
    if (index >= 0) {
        const logical = global.backend.get_monitor_manager().get_logical_monitors()
            .find(lm => lm.get_number() === index);
        const monitor = logical?.get_monitors()[0];
        if (monitor) {
            connector = monitor.get_connector() || fallback;
            name = monitor.get_display_name() || connector;
        }
    }
    return {connector, name, refreshHz, scale};
}

/** the signals whose last emission is shown next to a slow frame or a stall */
function eventSources() {
    return [
        {name: 'overview-showing', group: 'overview', target: Main.overview, signal: 'showing'},
        {name: 'overview-hidden', group: 'overview', target: Main.overview, signal: 'hidden'},
        {name: 'workspace', group: 'workspace', target: global.workspace_manager, signal: 'active-workspace-changed'},
        {name: 'window-created', group: 'windowCreated', target: global.display, signal: 'window-created'},
        {name: 'focus', group: 'focus', target: global.display, signal: 'notify::focus-window'},
        {name: 'monitors', group: 'monitors', target: Main.layoutManager, signal: 'monitors-changed'},
    ];
}

export class FrameProbeSubsystem {
    #settings;
    #controller = null;

    constructor(settings) {
        this.#settings = settings;
    }

    start() {
        if (this.#controller)
            return;
        this.#controller = new FrameProbeController({
            settings: this.#settings,
            makeRecorder: onError => new FrameRecorder({
                stage: global.stage,
                describeView,
                events: eventSources(),
                onError: e => {
                    logError(e, '[GCM] frame probe recorder failed');
                    onError(e);
                },
            }),
            isLocked: () => Main.sessionMode.isLocked,
            notify: (title, body) => Main.notify(title, body),
            timers: DEFAULT_TIMERS,
            nowIso: () => GLib.DateTime.new_now_local().format_iso8601(),
            shellVersion: Config.PACKAGE_VERSION,
        });
        this.#controller.start();
    }

    /**
     * Stops a running measurement and drops everything. Its result
     * (stoppedBy 'disable') is written from a low-priority idle afterwards.
     */
    stop() {
        const controller = this.#controller;
        this.#controller = null;
        controller?.stop();
    }
}
