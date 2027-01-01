// Unit: real GlassSubsystem and shutdown latch, with in-process actors and Meta.Laters.
import GLib from 'gi://GLib';

function load(path, deps, symbol) {
    const [, bytes] = GLib.file_get_contents(path);
    const code = new TextDecoder().decode(bytes).replace(/^import .*$/gm, '').replace(/^export /gm, '');
    return new Function(...Object.keys(deps), `${code}\nreturn ${symbol};`)(...Object.values(deps));
}

class Actor {
    signals = [];
    reads = 0;
    connect(name, fn) { this.connectObject(name, fn, null); }
    connectObject(...args) {
        const owner = args.pop();
        for (let i = 0; i < args.length; i += 2)
            this.signals.push({name: args[i], fn: args[i + 1], owner});
    }
    disconnectObject(owner) {
        if (this.dead)
            throw new Error('disconnect on disposed Shell actor');
        this.signals = this.signals.filter(s => s.owner !== owner);
    }
    emit(name, ...args) {
        for (const s of [...this.signals]) {
            if (s.name === name)
                s.fn(this, ...args);
        }
    }
    get_children() {
        if (this.dead)
            throw new Error('get_children on disposed Shell actor');
        this.reads++;
        return [];
    }
    destroy() {
        this.emit('destroy');
        this.signals = [];
        this.dead = true;
    }
}

function setup() {
    const uiGroup = new Actor(), overviewGroup = new Actor(), theme = new Actor();
    const Main = {uiGroup, layoutManager: {uiGroup, overviewGroup,
        modalDialogGroup: new Actor(), screenshotUIGroup: new Actor()}, messageTray: {_bannerBin: new Actor()}};
    const settings = new Actor();
    settings.get_boolean = () => true;
    settings.get_int = () => 10;
    const frames = new Map(), timers = new Map();
    let serial = 0, offer;
    const menu = new Actor(), box = new Actor();
    Object.assign(menu, {box, isOpen: true});
    Object.assign(box, {
        get_style: () => null, set_style() { this.writes = (this.writes ?? 0) + 1; },
        get_effect: () => ({}), remove_effect_by_name() {},
        get_theme_node: () => ({get_background_color: () => ({alpha: 255})}),
    });
    const laters = {
        add(_type, fn) { frames.set(++serial, fn); return serial; },
        remove(id) { frames.delete(id); },
    };
    const global = {display: new Actor(), compositor: {get_laters: () => laters}};
    const isShellClosing = load('lib/shellClosing.js', {Main, global}, 'isShellClosing');
    let hides = 0;
    class Layer { show() {} hide() { hides++; } }
    const deps = {
        global, Main, isShellClosing, Meta: {LaterType: {}}, St: {ThemeContext: {get_for_stage: () => theme}},
        GLib: {timeout_add_seconds(_p, _s, fn) { timers.set(++serial, fn); return serial; },
            source_remove: id => timers.delete(id)},
        OverviewBackdrop: Layer, DesktopMenuBlur: Layer, BlurRepaint: class { follow() {} forget() {} },
        surfacesOf: actor => [{box: actor, menu}],
        eachChipTarget: (actor, visit) => actor.get_children().forEach(visit),
        syncChip: actor => actor.syncs++, dropChip: actor => actor.drops++,
        tintedStyle: () => 'background-color: transparent;',
        onGlassOffered(fn) { offer = fn; return () => { offer = null; }; }, offeredGlass: () => [],
    };
    const Glass = load('modules/alienware-gnome-customizer-manager@hsx2coder/subsystems/glass/subsystem.js',
        deps, 'GlassSubsystem');
    const glass = new Glass(settings);
    glass.start();
    return {glass, uiGroup, overviewGroup, settings, frames, timers, global, box, menu, theme, isShellClosing,
        get hides() { return hides; }, offer: () => offer?.(),
        redraw() {
            for (const [id, fn] of [...frames]) {
                frames.delete(id);
                fn();
            }
        }};
}

function overview() {
    const h = setup();
    const group = h.overviewGroup;
    group.insert_child_at_index = layer => { group.child = layer; };
    group.set_child_below_sibling = layer => layer.get_children();
    group.get_theme_node = () => {
        group.get_children(); // fail on any query after dispose
        return {get_background_color: () => ({red: 1, green: 2, blue: 3})};
    };
    class Widget extends Actor {
        destroy_all_children() { this.get_children(); }
    }
    const Main = {layoutManager: Object.assign(new Actor(), {overviewGroup: group, monitors: []}),
        overview: new Actor()};
    const deps = {Main, global: h.global, isShellClosing: h.isShellClosing,
        St: {Widget, ThemeContext: {get_for_stage: () => h.theme}}};
    const Backdrop = load('modules/alienware-gnome-customizer-manager@hsx2coder/subsystems/glass/overview.js',
        deps, 'OverviewBackdrop');
    const backdrop = new Backdrop();
    backdrop.show({radius: 5, opacity: 50});
    return {...h, Main, backdrop};
}

function popup() {
    const h = setup();
    h.chip = Object.assign(new Actor(), {syncs: 0, drops: 0});
    h.box.get_children = () => { h.box.reads++; return [h.chip]; };
    h.uiGroup.get_children = () => [h.box];
    h.offer();
    h.redraw();
    return h;
}

export function run({assertEqual: eq}) {
    return [
        ['unit: normal overview hide twice drops hooks and destroys the layer once', () => {
            const h = overview();
            const layer = h.overviewGroup.child;
            let destroyed = 0;
            layer.connect('destroy', () => destroyed++);
            h.backdrop.hide();
            h.backdrop.hide();
            h.Main.overview.emit('showing');
            h.Main.layoutManager.emit('monitors-changed');
            h.theme.emit('notify::scale-factor');
            eq(destroyed, 1);
            eq(h.overviewGroup.reads, 2);
            eq(h.Main.overview.signals.length + h.Main.layoutManager.signals.length, 0);
        }],
        ['unit: overview scale callback cannot read the disposed group after shutdown', () => {
            const h = overview();
            h.theme.emit('notify::scale-factor');
            eq(h.overviewGroup.reads, 3);
            h.uiGroup.destroy();
            h.overviewGroup.destroy();
            h.theme.emit('notify::scale-factor');
            eq(h.overviewGroup.reads, 3);
        }],
        ['unit: overview showing and monitor callbacks cannot restack or rebuild a destroyed layer', () => {
            const h = overview();
            const layer = h.overviewGroup.child;
            h.Main.overview.emit('showing');
            h.Main.layoutManager.emit('monitors-changed');
            eq(layer.reads, 3);
            h.uiGroup.destroy();
            layer.destroy();
            h.Main.overview.emit('showing');
            h.Main.layoutManager.emit('monitors-changed');
            eq(layer.reads, 3);
        }],
        ['unit: shutdown stop before actor destroy ignores late styles but keeps destroy cleanup', () => {
            const h = popup();
            const before = h.box.writes;
            h.box.emit('style-changed');
            eq(h.box.writes > before, true);
            const live = h.box.writes;
            h.uiGroup.destroy();
            h.glass.stop();
            h.box.emit('style-changed');
            eq(h.box.writes, live);
            h.box.destroy();
            eq(h.menu.signals.length, 0, 'destroy must still release menu callbacks');
        }],
        ['unit: closing without stop skips open and pseudo-class callbacks on surviving actors', () => {
            const h = popup();
            h.menu.emit('open-state-changed', true);
            h.chip.emit('notify::pseudo-class');
            eq(h.box.reads, 2);
            eq(h.chip.syncs, 2);
            h.uiGroup.destroy();
            h.menu.emit('open-state-changed', true);
            h.chip.emit('notify::pseudo-class');
            eq(h.box.reads, 2, 'late open must not scan the popup');
            eq(h.chip.syncs, 2, 'late notification must not restyle a chip');
            h.chip.destroy();
            h.box.destroy();
            eq(h.menu.signals.length, 0);
        }],
        ['unit: normal stop twice disconnects handlers and restores the popup only once', () => {
            const h = popup();
            h.glass.stop();
            h.glass.stop();
            eq(h.box.signals.length + h.menu.signals.length + h.chip.signals.length, 0);
            eq(h.chip.drops, 1);
            eq(h.hides, 2, 'one hide per layer even across repeated stop');
            eq(h.theme.signals.length, 0);
            eq(h.frames.size + h.timers.size, 0);
        }],
        ['unit: live popups coalesce, rediscover children and stop cancels all deferred work', () => {
            const h = setup();
            eq(h.uiGroup.reads, 1);
            h.uiGroup.emit('child-added');
            h.offer();
            eq(h.frames.size, 1);
            h.redraw();
            eq(h.overviewGroup.reads, 2);
            h.overviewGroup.emit('child-added');
            eq(h.frames.size, 1);
            h.glass.stop();
            h.offer();
            h.uiGroup.emit('child-added');
            eq(h.frames.size + h.timers.size, 0);
        }],
        ['unit: a queued chip scan cannot outlive the UI group', () => {
            const h = setup();
            h.uiGroup.get_children = () => [h.box];
            h.offer();
            h.redraw();
            eq(h.box.reads, 1);
            h.box.emit('queue-relayout');
            eq(h.frames.size, 1);
            h.redraw();
            eq(h.box.reads, 2);
            h.box.emit('queue-relayout');
            h.uiGroup.destroy();
            eq(h.frames.size, 0);
            h.box.emit('queue-relayout');
            eq(h.frames.size, 0, 'no actor retained for a late relayout');
            h.box.destroy();
        }],
        ['unit: a dispatched chip scan must not query the menu after display closing', () => {
            const h = setup();
            h.uiGroup.get_children = () => [h.box];
            h.offer();
            h.redraw();
            h.box.emit('queue-relayout');
            h.global.display.emit('closing');
            h.redraw();
            eq(h.box.reads, 1);
            h.box.destroy();
            h.uiGroup.destroy();
            eq(h.frames.size + h.timers.size, 0);
        }],
        ['unit: teardown without disable cancels adoption before the nested shutdown loop', () => {
            const h = setup();
            h.uiGroup.emit('child-added');
            eq(h.frames.size, 1);
            h.uiGroup.destroy();
            h.overviewGroup.destroy();
            h.redraw();
            eq(h.frames.size + h.timers.size, 0);
            h.offer();
            eq(h.frames.size, 0, 'an offer must not restart adoption');
            h.glass.stop();
        }],
        ['unit: already dispatched redraw and theme change skip disposed overview during shutdown', () => {
            const h = setup();
            h.offer();
            const [id, dispatched] = [...h.frames][0];
            h.frames.delete(id);
            h.global.display.emit('closing');
            h.overviewGroup.destroy();
            dispatched();
            h.settings.emit('changed::glass-opacity');
            eq(h.uiGroup.reads, 1);
            eq(h.frames.size, 0);
        }],
    ];
}
