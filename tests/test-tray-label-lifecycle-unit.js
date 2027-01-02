// Unit: exercise the real tooltip timer and tray row callbacks without Shell.
// Removing a child severs its stage link, but does not emit destroy.
import GLib from 'gi://GLib';

const folder = 'modules/alienware-topbar@hsx2coder/subsystems/appindicator';
function source(file) {
    const [, bytes] = GLib.file_get_contents(`${GLib.get_current_dir()}/${folder}/${file}`);
    return new TextDecoder().decode(bytes);
}

class Actor {
    constructor(props = {}) {
        this.signals = new Map();
        this.children = [];
        this.clutter_text = {};
        this.measured = 0;
        Object.assign(this, props);
    }
    connect(key, fn) { this.signals.set(key, fn); return key; }
    disconnect(id) { this.signals.delete(id); }
    emit(key) { this.signals.get(key)?.(this); }
    add_child(child) { this.children.push(child); child.parent = this; }
    remove_child(child) { this.children.splice(this.children.indexOf(child), 1); child.parent = null; }
    get_stage() { return this.parent?.get_stage() ?? null; }
    destroy() {
        if (this.destroyed)
            throw new Error('double destroy');
        this.destroyed = true;
        this.emit('destroy');
        this.parent?.remove_child(this);
        for (const child of [...this.children])
            child.destroy();
    }
    measure() {
        this.measured++;
        if (this.destroyed || !this.get_stage())
            throw new Error(`off-stage measurement: ${this.style_class}`);
    }
    get_preferred_width() { this.measure(); return [10, 100]; }
    get_preferred_height() { this.measure(); return [10, 24]; }
    get_preferred_size() { this.measure(); return [10, 10, 120, 32]; }
    set_position(x, y) { this.position = [x, y]; }
    set_pivot_point() {}
    add_style_class_name() {}
    remove_style_class_name() {}
    seedFrom() {}
    ease() { this.animated = true; }
}

const monitor = {x: 0, y: 0, width: 1000, height: 800};
const noop = () => {};
const St = {BoxLayout: Actor, Bin: Actor, Label: Actor};
const Clutter = {ActorAlign: {}, ModifierType: {BUTTON1_MASK: 1}, AnimationMode: {}};
const tooltipSrc = source('trayTooltip.js');
const fanSrc = source('trayFan.js');

function tooltip() {
    const uiGroup = new Actor();
    uiGroup.get_stage = () => uiGroup;
    const button = new Actor({mapped: true, hover: true,
        get_transformed_position: () => [50, 10], get_transformed_size: () => [20, 16]});
    uiGroup.add_child(button);
    let timer = null, name = 'short';
    const libs = {
        get_monotonic_time: () => 0, timeout_add(_p, _ms, run) { timer = run; return 1; },
        source_remove() { timer = null; },
    };
    const deps = {
        GLib: libs, Clutter, St, global: {get_pointer: () => [0, 0, 0]},
        Main: {uiGroup, panel: {menuManager: {}}, layoutManager: {findMonitorForActor: () => monitor}},
        offerGlass: noop, sharpenText: noop,
    };
    const Tooltip = new Function(...Object.keys(deps),
        `${tooltipSrc.slice(tooltipSrc.indexOf('const SHOW_DELAY_MS')).replace('export class', 'class')}\nreturn TrayTooltip;`
    )(...Object.values(deps));
    const tip = new Tooltip(button, () => name);
    button.emit('notify::hover');
    return {tip, button, uiGroup, fire() { const run = timer; timer = null; run?.(); },
        rename() { name = 'resolved name'; tip.refresh(); }};
}

function fan() {
    let lookupError;
    const deps = {
        Clutter, St, Pango: {EllipsizeMode: {}}, AppIndicator: {IconActor: class extends Actor { constructor() { super(); } }},
        logError: error => { lookupError = error; },
        offerGlass: noop, applySaturation: noop, applyBrightnessContrast: noop,
        findCustomIconRule: noop, trayFanLabel: item => item.appName || item.label,
    };
    const View = new Function(...Object.keys(deps),
        `${fanSrc.slice(fanSrc.indexOf('class TrayFanView'), fanSrc.indexOf('export class TrayFanController'))}\nreturn TrayFanView;`
    )(...Object.values(deps));
    const view = Object.create(View.prototype);
    Object.assign(view, {
        _monitor: monitor, _labelSide: 'left', opened: true, _makeDraggable: noop, _isAlerted: () => false,
        _settings: {get_int: () => 255, get_boolean: () => true, get_value: () => ({deep_unpack: () => []})},
    });
    let resolve;
    const promise = new Promise(done => { resolve = done; });
    const indicator = new Actor({title: 'title', label: 'label', lookupApp: () => promise});
    const stage = new Actor();
    stage.get_stage = () => stage;
    view.actor = new Actor();
    stage.add_child(view.actor);
    const row = view._buildRow({indicator});
    view.actor.add_child(row);
    row._slot = {x: 100, y: 80};
    return {view, row, indicator, stage, async lookup() {
        resolve({get_name: () => 'app'});
        await promise;
        await Promise.resolve(); // flush the production .catch(logError) as well
        if (lookupError)
            throw lookupError;
    }};
}

export function run({assert, assertEqual}) {
    return [
        ['unit: mapped tray tooltip shows, refreshes and hides on hover out', () => {
            const h = tooltip();
            h.fire();
            const label = h.tip._label;
            assert(label.animated && label.measured === 2);
            assertEqual([label.translation_x, label.translation_y].join(), '10,32');
            h.rename();
            assertEqual(label.measured, 4);
            assertEqual(label.text, 'resolved name');
            h.button.hover = false;
            h.button.emit('notify::hover');
            assert(label.destroyed && !h.tip._label);
            h.rename();
        }],
        ['unit: button destruction cancels a pending show and destroys a visible tooltip', () => {
            for (const visible of [false, true]) {
                const h = tooltip();
                if (visible)
                    h.fire();
                h.button.destroy();
                h.fire();
                h.rename();
                assertEqual(h.uiGroup.children.length, 0);
                assert(!h.tip._label);
            }
        }],
        ['unit: external label destruction clears the reference before name resolution', () => {
            const h = tooltip();
            h.fire();
            const label = h.tip._label;
            label.destroy();
            h.rename();
            h.tip.hide();
            assert(!h.tip._label && label.measured === 2);
        }],
        ['unit: late name after tooltip removal must not measure an unattached label', () => {
            const h = tooltip();
            h.fire();
            const label = h.tip._label;
            h.uiGroup.remove_child(label);
            h.rename();
            assertEqual(label.measured, 2);
            assert(!h.tip._label && label.destroyed, 'drop the orphan before the next hover');
        }],
        ['unit: late fan lookup does not measure a detached row or lose the new name', async () => {
            const h = fan();
            h.stage.remove_child(h.view.actor);
            await h.lookup();
            assertEqual(h.row.measured, 0);
            assertEqual(h.row._label.text, 'app');
        }],
        ['unit: app lookup positions a live fan row, never a destroyed one', async () => {
            for (const destroyed of [false, true]) {
                const h = fan();
                if (destroyed)
                    h.row.destroy();
                await h.lookup();
                assertEqual(h.row.measured, destroyed ? 0 : 1);
                assertEqual(h.indicator.signals.size, destroyed ? 0 : 3);
            }
        }],
    ];
}
