// Square corners: what is written into gtk.css (headless-safe).
import GLib from 'gi://GLib';

import {
    addBlock,
    BEGIN,
    cssRules,
    squareBlock,
    stripBlock,
} from '../modules/alienware-gnome-customizer-manager@hsx2coder/subsystems/square-corners/logic.js';

const same = (a, b, msg) => {
    if (JSON.stringify(a) !== JSON.stringify(b))
        throw new Error(`${msg}: ${JSON.stringify(a)} !== ${JSON.stringify(b)}`);
};
const rules = block => block.split('\n').slice(2, -2);

const WINDOWS = 'modules/alienware-gnome-customizer-manager@hsx2coder/subsystems/square-corners/windows.js';

function readText(path) {
    const [, bytes] = GLib.file_get_contents(`${GLib.get_current_dir()}/${path}`);
    return new TextDecoder().decode(bytes);
}

// A plain object with the connectObject/disconnectObject protocol the shell adds
// to GObject, enough to drive the window actor and display signals in-process.
class FakeSignals {
    constructor() {
        this._handlers = [];
    }

    connectObject(...args) {
        const owner = args.pop();
        for (let i = 0; i < args.length; i += 2)
            this._handlers.push({signal: args[i], handler: args[i + 1], owner});
    }

    disconnectObject(owner) {
        this._handlers = this._handlers.filter(h => h.owner !== owner);
    }

    emit(signal, ...args) {
        for (const entry of [...this._handlers]) {
            if (entry.signal !== signal || !this._handlers.includes(entry))
                continue;
            entry.handler(this, ...args);
        }
    }
}

// Clutter's allocation flags, as far as square corners touch them: setting a
// property or queueing a relayout sets needs-allocation; allocate() clears it
// on mapped actors or visible subtrees with a mapped clone, including the
// children they allocate. Mapping clears the flags and then queues a relayout
// again, which sets them, and notifies "mapped" on the way down the tree.
class FakeActor extends FakeSignals {
    constructor(options = {}) {
        super();
        this.name = options.name ?? 'unnamed';
        this.clip_to_allocation = Boolean(options.clip_to_allocation);
        this.children = [];
        this._parent = null;
        this._effects = [];
        this.width = 0;
        this.height = 0;
        this.x = 0;
        this.y = 0;
        this.mapped = false;
        this.visible = true;
        this.needsAllocation = false;
        this.allocations = 0;
        this._source = null;
        this._clones = new Set();
        if (typeof this._init === 'function' && this._init !== FakeActor.prototype._init)
            this._init();
    }

    _init() {}

    get first_child() {
        return this.children[0] ?? null;
    }

    get source() {
        return this._source;
    }

    set source(value) {
        if (value === this._source)
            return;
        this._source?._clones.delete(this);
        this._source = value;
        this._source?._clones.add(this);
        this.queue_relayout();
    }

    get_children() {
        return [...this.children];
    }

    get_parent() {
        return this._parent;
    }

    get_effects() {
        return [...this._effects];
    }

    add_effect(effect) {
        this._effects.push(effect);
    }

    has_allocation() {
        return this._parent !== null && this.visible && !this.needsAllocation;
    }

    has_mapped_clones() {
        for (let actor = this; actor?.visible; actor = actor.get_parent()) {
            if ([...actor._clones].some(clone => clone.mapped))
                return true;
        }
        return false;
    }

    _unmap() {
        if (!this.mapped)
            return;
        this.mapped = false;
        this.emit('notify::mapped');
        for (const child of this.children)
            child._unmap();
    }

    _map() {
        if (this.mapped)
            return;
        this.mapped = true;
        this.needsAllocation = false;
        this.queue_relayout();
        this.emit('notify::mapped');
        for (const child of [...this.children])
            child._map();
    }

    map() {
        this._map();
    }

    add_child(child) {
        if (child._parent)
            child._parent.remove_child(child);
        child._parent = this;
        this.children.push(child);
        if (this.mapped && this.visible && child.visible)
            child._map();
        this.needsAllocation = true;
        this.emit('child-added', child);
    }

    remove_child(child) {
        const i = this.children.indexOf(child);
        if (i < 0)
            return;
        this.children.splice(i, 1);
        child._parent = null;
        child._unmap();
        this.needsAllocation = true;
    }

    set_child_above_sibling(child, sibling) {
        const i = this.children.indexOf(child);
        if (i < 0)
            return;
        this.children.splice(i, 1);
        const at = sibling ? this.children.indexOf(sibling) + 1 : this.children.length;
        this.children.splice(at, 0, child);
    }

    set_size(width, height) {
        if (this.width === width && this.height === height)
            return;
        this.width = width;
        this.height = height;
        this.queue_relayout();
    }

    set_position(x, y) {
        if (this.x === x && this.y === y)
            return;
        this.x = x;
        this.y = y;
        this.queue_relayout();
    }

    // Clutter propagates a source's relayout to its clones and their layout
    // parents. These patches use a normal layout, unlike the window actor.
    queue_relayout() {
        if (this.needsAllocation)
            return;
        this.needsAllocation = true;
        for (const clone of this._clones)
            clone.queue_relayout();
        if (this.source)
            this._parent?.queue_relayout();
    }

    _allocate() {
        if (!this.mapped && !this.has_mapped_clones())
            return;
        this.needsAllocation = false;
        this.allocations++;
        for (const child of this.children) {
            if (child.visible)
                child._allocate();
        }
    }

    allocate_preferred_size(x, y) {
        if (!this.mapped && !this.has_mapped_clones())
            return;
        this.x = x;
        this.y = y;
        this._allocate();
    }

    destroy() {
        if (this._parent)
            this._parent.remove_child(this);
        for (const child of [...this.children])
            child.destroy();
        this.source = null;
        this.destroyed = true;
    }
}

class FakeWindow extends FakeSignals {
    constructor(actor, frame) {
        super();
        this._actor = actor;
        this.frame = {...frame};
        this.buffer = {...frame};
        this.frame.contains_rect = rect => frame.x <= rect.x && frame.y <= rect.y &&
            frame.x + frame.width >= rect.x + rect.width && frame.y + frame.height >= rect.y + rect.height;
        this.title = 'App';
        this.window_type = 0;
        this.fullscreen = false;
        this.minimized = false;
        this.customJS_ding = false;
    }

    get_compositor_private() {
        return this._actor;
    }

    get_frame_rect() {
        return {...this.frame};
    }

    get_buffer_rect() {
        return {...this.buffer};
    }

    is_maximized() {
        return false;
    }

    is_monitor_sized() {
        return false;
    }

    is_on_all_workspaces() {
        return false;
    }

    get_workspace() {
        return null;
    }
}

function squareWindowsHarness() {
    const source = readText(WINDOWS)
        .replace(/^import .*$/gm, '')
        .replace(/^export class SquareWindows/m, 'class SquareWindows');
    const laters = new Map();
    let nextLater = 1;
    class FakeEffect {
        constructor() {
            this.uniforms = new Map();
        }

        add_glsl_snippet() {}

        get_uniform_location(name) {
            return name;
        }

        set_uniform_float(location, count, values) {
            this.uniforms.set(location, values);
        }

        queue_repaint() {}
    }
    const Clutter = {
        Actor: FakeActor,
        Clone: class Clone extends FakeActor {},
    };
    const Shell = {GLSLEffect: FakeEffect};
    const GObject = {registerClass: (_meta, cls) => cls};
    const Graphene = {Point3D: class Point3D { constructor() { this.x = 0; this.y = 0; this.z = 0; } }};
    const Meta = {
        WindowType: {NORMAL: 0, DESKTOP: 1, DOCK: 2, DND: 3, DIALOG: 4, MODAL_DIALOG: 5},
        LaterType: {BEFORE_REDRAW: 0},
    };
    const Cogl = {SnippetHook: {FRAGMENT: 0}};
    const display = new FakeSignals();
    display.get_window_actors = () => [];
    display.sort_windows_by_stacking = windows => windows;
    const overview = new FakeSignals();
    overview.visible = false;
    const global = {
        display,
        get_window_actors: () => [],
        compositor: {
            get_laters: () => ({
                add: (_type, callback) => {
                    const id = nextLater++;
                    laters.set(id, callback);
                    return id;
                },
                remove: id => laters.delete(id),
            }),
        },
    };
    const {SquareWindows} = new Function(
        'Clutter', 'Cogl', 'GLib', 'GObject', 'Graphene', 'Meta', 'Shell', 'Main',
        'onPreviews', 'previewing', 'global',
        `${source}\nreturn {SquareWindows};`,
    )(
        Clutter, Cogl, {SOURCE_REMOVE: false}, GObject, Graphene, Meta, Shell, {overview},
        () => () => {}, () => false, global,
    );
    const windows = new SquareWindows();
    windows.enable();
    return {windows, display, laters};
}

const cornerPatches = actor =>
    actor.get_children().filter(child => child.name === 'hsxSquareCornerPatch');

const pendingAllocations = actor => {
    const pending = [];
    // Only inspect attached, mapped pairs. Pending layout is a prerequisite for
    // a stage-view warning, not a claim that Clutter will visit a dirty view.
    for (const patch of cornerPatches(actor).filter(p => p.mapped)) {
        if (patch.needsAllocation)
            pending.push(`${patch.name}`);
        for (const child of patch.get_children()) {
            if (child.mapped && child.needsAllocation)
                pending.push(`${child.name}`);
        }
    }
    return pending;
};

function checkCorners(actor, source, label) {
    const patches = cornerPatches(actor);
    same(patches.length, 4, `${label}: four patches`);
    same(patches.every(p => p.mapped && p.first_child.mapped && p.first_child.source === source),
        true, `${label}: four mapped clones of the current surface`);
    same(pendingAllocations(actor), [], `${label}: allocated patch/clone pairs`);
    return patches;
}

export default [
    ['mapped child addition, replacement at fixed geometry and remap allocate all four corners', () => {
        const {windows, display} = squareWindowsHarness();
        const actor = new FakeActor();
        const window = new FakeWindow(actor, {x: 0, y: 0, width: 800, height: 600});
        actor.map();
        display.emit('window-created', window);
        const old = new FakeActor();
        actor.add_child(old);
        const patches = checkCorners(actor, old, 'surface added to mapped actor');
        actor.remove_child(old);
        const source = new FakeActor();
        actor.add_child(source);
        checkCorners(actor, source, 'source replaced without moving a patch');
        actor._unmap();
        same(patches.every(p => !p.mapped && !p.first_child.mapped), true, 'unmapped subtree');
        actor.map();
        checkCorners(actor, source, 'remapped without a size notification');
        windows.disable();
    }],
    ['cover detaches all pairs, uncover remaps them, destroy cleans detached patches', () => {
        const {windows, display, laters} = squareWindowsHarness();
        function beforeRedraw() {
            for (const [id, callback] of [...laters]) {
                laters.delete(id);
                callback();
            }
        }
        const actor = new FakeActor(), source = new FakeActor();
        actor.add_child(source);
        actor.map();
        const window = new FakeWindow(actor, {x: 40, y: 40, width: 700, height: 500});
        display.emit('window-created', window);
        const patches = checkCorners(actor, source, 'uncovered');
        const above = new FakeWindow(new FakeActor(), {x: 0, y: 0, width: 900, height: 700});
        display.emit('window-created', above);
        beforeRedraw();
        same(cornerPatches(actor).length, 0, 'fully covered actor has no attached patches');
        same(patches.every(p => !p.mapped && !p.first_child.mapped && !p.destroyed), true, 'parked');
        actor._unmap();
        actor.map();
        same(cornerPatches(actor).length, 0, 'remapping a covered window keeps patches detached');
        above.minimized = true;
        above.emit('notify::minimized');
        beforeRedraw();
        checkCorners(actor, source, 'uncover before redraw');
        same(patches.every(p => p.get_parent() === actor), true, 'reattach the same four pairs');
        above.minimized = false;
        above.emit('notify::minimized');
        beforeRedraw();
        actor.emit('destroy');
        same(patches.every(p => p.destroyed), true, 'destroy also disposes detached patches');
        windows.disable();
        same(laters.size, 0, 'disable cancels pending cover');
    }],
    ['a mapped Overview clone keeps all four unmapped corners eligible for allocation', () => {
        const {windows, display} = squareWindowsHarness();
        const actor = new FakeActor(), source = new FakeActor();
        const window = new FakeWindow(actor, {x: 0, y: 0, width: 800, height: 600});
        actor.add_child(source);
        const preview = new FakeActor();
        preview.source = actor;
        preview.map();
        display.emit('window-created', window);
        const patches = cornerPatches(actor);
        same(patches.length, 4, 'four corners attached to unmapped window');
        const pairs = patches.flatMap(p => [p, p.first_child]);
        same(pairs.every(a => !a.mapped && a.has_mapped_clones()), true, 'preview uses the window subtree');
        same(pairs.every(a => a.has_allocation()), true, 'allocated on attach via the ancestor clone');
        const counts = pairs.map(a => a.allocations);
        actor.emit('notify::size');
        same(pairs.map(a => a.allocations), counts, 'stable sync does not allocate twice');
        source.set_size(801, 600);
        same(pairs.every(a => a.needsAllocation), true, 'all eight actors need layout');
        actor.emit('notify::size');
        same(pairs.every(a => a.has_allocation() && !a.mapped), true, 'allocated without remapping');
        preview.destroy();
        same(pairs.some(a => a.has_mapped_clones()), false, 'no mapped preview after destroy');
        windows.disable();
    }],
    ['source size changes queue clone layout even with fixed corner offsets', () => {
        const {windows, display} = squareWindowsHarness();
        const actor = new FakeActor(), source = new FakeActor();
        const window = new FakeWindow(actor, {x: 0, y: 0, width: 800, height: 600});
        source.set_size(800, 600);
        actor.add_child(source);
        actor.map();
        display.emit('window-created', window);
        actor._allocate(); // finish the initial layout before the request below
        const patches = checkCorners(actor, source, 'initial layout');
        const positions = patches.map(p => [p.x, p.y]);
        source.set_size(801, 600);
        same(patches.every(p => p.first_child.needsAllocation), true, 'source requests layout on all clones');
        actor.emit('notify::size');
        same(patches.map(p => [p.x, p.y]), positions, 'no frame/buffer geometry change');
        checkCorners(actor, source, 'after sync with only a source relayout');
        windows.disable();
    }],
    ['rules are read through comments, strings, @media and past @keyframes', () => {
        const css = `@define-color a #fff; @import url("x.css");
            /* } */ a { b: url("}{"); }
            @media (x) { c,
            d { e: f; } }
            @keyframes k { from { g: h; } }`;
        same(cssRules(css).map(r => r.selector.replace(/\s+/g, ' ')), ['a', 'c, d'], 'selectors');
    }],
    ['every rounded selector is squared, once', () => {
        const css = `button { color: red; border-radius: 2px 2px 0 0; }
            button.pill { border-radius: 9999px; }
            headerbar button { border-radius: 0 0 0 0; }
            row { border-top-left-radius: 12px; }
            box { margin: 1px; }`;
        same(rules(squareBlock(css, 'button { border-radius: 4px; } entry.search { border-radius: 100px; }')), [
            'button { border-radius: 0; }',
            'entry.search { border-radius: 0; }',
            'button.pill { border-radius: 0; }',
            'row { border-radius: 0; }',
        ], 'squared');
    }],
    ['dots, knobs and avatars are left round', () => {
        const css = `radio, check { border-radius: 100%; }
            scale > trough > slider { border-radius: 100%; }
            scrollbar slider { border-radius: 8px; }
            avatar.big { border-radius: 9999px; }
            a:not(.b, .c) { border-radius: 3px; }`;
        const block = squareBlock(css);
        same(rules(block), [
            'check { border-radius: 0; }',
            'scrollbar slider { border-radius: 0; }',
            'a:not(.b, .c) { border-radius: 0; }',
        ], 'squared');
        same(block.includes('radio, avatar, scale slider'), true, 'kept');
    }],
    ['the block is added once and leaves the file as it was', () => {
        const own = 'window { border-radius: 8px; }\n';
        const once = addBlock(own);
        same(addBlock(once), once, 'twice is once');
        same(once.startsWith(own + BEGIN), true, 'after the own rules');
        same(stripBlock(once), own, 'taken out');
        same(stripBlock(addBlock('')), '', 'a file of ours only');
        same(stripBlock(`${once}a {}\n`), `${own}a {}\n`, 'rules added after the block stay');
    }],
    ['a new window mapped after its patches were attached leaves nothing needing allocation', () => {
        const {windows, display} = squareWindowsHarness();
        const actor = new FakeActor({name: 'MetaWindowActorWayland'});
        const window = new FakeWindow(actor, {x: 100, y: 80, width: 800, height: 600});
        display.emit('window-created', window);
        // The surface child arrives before the window actor is mapped; #show()
        // attaches the patches then, while Clutter cannot allocate them yet.
        actor.add_child(new FakeActor({name: 'surface'}));
        same(cornerPatches(actor).length, 4, 'four patches attached');
        actor.map();
        same(pendingAllocations(actor), [], 'patches and clones allocated after map');
        windows.disable();
    }],
    ['a resize after the patches are shown leaves them allocated', () => {
        const {windows, display} = squareWindowsHarness();
        const actor = new FakeActor({name: 'MetaWindowActorWayland'});
        actor.map();
        actor.add_child(new FakeActor({name: 'surface'}));
        const window = new FakeWindow(actor, {x: 100, y: 80, width: 800, height: 600});
        display.emit('window-created', window);
        const patches = cornerPatches(actor);
        same(patches.length, 4, 'four patches attached');
        same(pendingAllocations(actor), [], 'shown without pending allocation');
        window.frame = {x: 100, y: 80, width: 1000, height: 700};
        window.buffer = {...window.frame};
        window.emit('size-changed', window);
        same(pendingAllocations(actor), [], 'patches and clones allocated after resize');
        same(patches.map(patch => [patch.x, patch.y]).join('|'), '0,0|974,0|0,674|974,674',
            'corner positions unchanged');
        same(patches.every(patch => patch.width === 26 && patch.height === 26), true, 'patch side');
        same(patches.map(patch => {
            const clone = patch.first_child;
            return [clone.origin.x, clone.origin.y, clone.y];
        }).join('|'), '0,0,0|974,0,0|0,674,-674|974,674,-674', 'clone geometry');
        windows.disable();
    }],
];
