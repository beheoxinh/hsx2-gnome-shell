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

    connect(signal, handler) {
        this._handlers.push({signal, handler});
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

// Clutter's layout, as far as the corners meet it (clutter-actor.c, 50.6):
// - a change asks the actor, its clones and its parents for a layout, unless
//   it has asked already;
// - mapping asks again, unmapping asks for the parent, a new child only for a
//   parent that has a mapped clone;
// - a layout skips what is neither mapped nor cloned, and what has not asked;
// - an actor that is taken off loses its box, and does not ask for a new one;
// - 'notify::allocation' and 'notify::size' come in the middle of a layout.
class FakeActor extends FakeSignals {
    static $gtype = {name: 'ClutterActor'};

    constructor(options = {}) {
        super();
        this.name = options.name ?? 'unnamed';
        this.children = [];
        this._parent = null;
        this._effects = [];
        this.width = 0;
        this.height = 0;
        this.x = 0;
        this.y = 0;
        this.mapped = false;
        this.needsLayout = true;
        this.box = null;
        this.opacity = options.opacity ?? 255;
        this.redraws = 0;
        this._source = null;
        this._clones = new Set();
        this._init();
    }

    _init() {}

    get first_child() {
        return this.children[0] ?? null;
    }

    get last_child() {
        return this.children.at(-1) ?? null;
    }

    get source() {
        return this._source;
    }

    set source(value) {
        this._source?._clones.delete(this);
        this._source = value;
        this._source?._clones.add(this);
        this.queue_relayout();
    }

    get_children() {
        return [...this.children];
    }

    get_next_sibling() {
        return this._parent.children[this._parent.children.indexOf(this) + 1] ?? null;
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

    /** mapped, or in a clone that is */
    get used() {
        for (let actor = this; actor; actor = actor._parent) {
            if (actor.mapped || [...actor._clones].some(clone => clone.mapped))
                return true;
        }
        return false;
    }

    map() {
        this.mapped = true;
        this._askAgain();
        this.children.forEach(child => child.map());
    }

    unmap() {
        if (!this.mapped)
            return;
        this.children.forEach(child => child.unmap());
        this.mapped = false;
        this._parent?.queue_relayout();
    }

    add_child(child) {
        this.insert_child_above(child, null);
    }

    insert_child_above(child, sibling) {
        child._parent = this;
        this._insertAbove(child, sibling);
        if (this.mapped)
            child.map();
        else if (this.used)
            this._askAgain();
        this.emit('child-added', child);
    }

    remove_child(child) {
        child.unmap();
        this.children.splice(this.children.indexOf(child), 1);
        child._parent = null;
        child._loseBox();
    }

    _loseBox() {
        this.box = null;
        this.children.forEach(child => child._loseBox());
    }

    set_child_above_sibling(child, sibling) {
        this.children.splice(this.children.indexOf(child), 1);
        this._insertAbove(child, sibling);
        this.queue_relayout();
    }

    /** on top of all without a sibling */
    _insertAbove(child, sibling) {
        const at = sibling ? this.children.indexOf(sibling) + 1 : this.children.length;
        this.children.splice(at, 0, child);
    }

    set_size(width, height) {
        Object.assign(this, {width, height});
        this.queue_relayout();
    }

    set_position(x, y) {
        if (this.x === x && this.y === y)
            return;
        Object.assign(this, {x, y});
        this.queue_relayout();
    }

    _askAgain() {
        this.needsLayout = false;
        this.queue_relayout();
    }

    queue_relayout() {
        if (this.needsLayout)
            return;
        this.needsLayout = true;
        this._clones.forEach(clone => clone.queue_relayout());
        this._parent?.queue_relayout();
    }

    queue_redraw() {
        this.redraws++;
    }

    layout() {
        const box = [this.x, this.y, this.width, this.height];
        if (!this.used || !this.needsLayout && String(box) === String(this.box))
            return;
        const moved = String(box) !== String(this.box);
        const resized = String(box.slice(2)) !== String(this.box?.slice(2));
        this.needsLayout = false;
        this.box = box;
        this.children.forEach(child => child.layout());
        if (moved)
            this.emit('notify::allocation');
        if (resized)
            this.emit('notify::size');
    }

    destroy() {
        this._parent?.remove_child(this);
        this.get_children().forEach(child => child.destroy());
        if (this._source)
            this.source = null;
        this.destroyed = true;
    }
}

// one of MetaSurfaceContainerActorWayland, MetaSurfaceActorX11
class FakeSurface extends FakeActor {
    static $gtype = {name: 'MetaSurfaceActorX11'};
}

class FakeWindow extends FakeSignals {
    constructor(actor, frame) {
        super();
        this._actor = actor;
        this.frame = {...frame};
        this.buffer = {...frame};
        this.title = 'App';
        this.window_type = 0;
        this.fullscreen = false;
        this.minimized = false;
        this.customJS_ding = false;
        this.workspace = 1;
    }

    get_compositor_private() {
        return this._actor;
    }

    get_frame_rect() {
        const {x, y, width, height} = this.frame;
        return {...this.frame, contains_rect: rect => x <= rect.x && y <= rect.y &&
            x + width >= rect.x + rect.width && y + height >= rect.y + rect.height};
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
        return this.workspace;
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
    const actors = [];
    // One frame, in Mutter's order: the laters queued before it (what they
    // queue themselves comes with the next one), then the layout. After that
    // Mutter warns about every actor in use that needs yet another layout.
    const frame = () => {
        for (const [id, callback] of [...laters]) {
            laters.delete(id);
            callback();
        }
        actors.forEach(actor => actor.layout());
        const pending = actor => [...actor.used && actor.needsLayout ? [actor.name] : [], ...actor.children.flatMap(pending)];
        same(actors.flatMap(pending), [], 'nothing needs a layout after the layout');
    };
    /** a new window of this size with its surface */
    const open = (rect, {mapped = true} = {}) => {
        const actor = new FakeActor({name: 'window'}), surface = new FakeSurface({name: 'surface'});
        actor.set_size(rect.width, rect.height);
        actor.add_child(surface);
        if (mapped)
            actor.map();
        actors.push(actor);
        const window = new FakeWindow(actor, rect);
        display.emit('window-created', window);
        return {actor, surface, window};
    };
    const windows = new SquareWindows();
    windows.enable();
    return {windows, overview, laters, frame, open};
}

const cornerPatches = actor =>
    actor.get_children().filter(child => child.name === 'hsxSquareCornerPatch');

/** four patches right above `source`, laid out and drawn, each a copy of it */
function checkCorners(actor, source, label) {
    const patches = cornerPatches(actor);
    const at = actor.children.indexOf(source) + 1;
    same([patches.length, actor.children.slice(at, at + 4).filter(p => patches.includes(p)).length], [4, 4], `${label}: four right above`);
    same(patches.every(p => p.first_child.source === source), true, `${label}: copies of the window`);
    same(patches.every(p => p.box && p.first_child.box && p.opacity === 255), true, `${label}: laid out and drawn`);
    return patches;
}

export default [
    ['patches copy the surface and lie right above it, whatever else the window actor holds', () => {
        const {windows, frame, open} = squareWindowsHarness();
        const {actor, surface} = open({x: 0, y: 0, width: 800, height: 600});
        const above = open({x: 0, y: 0, width: 800, height: 600}).window;
        const cover = on => {
            above.minimized = !on;
            above.emit('notify::minimized');
            frame();
        };
        cover(false);
        checkCorners(actor, surface, 'new window');
        // the window has left fullscreen, its client has not yet
        const background = new FakeActor({name: 'background'});
        actor.add_child(background);
        actor.children.unshift(actor.children.pop());
        frame();
        checkCorners(actor, surface, 'with a background');
        // GNOME's "not responding" dialog, the preview of an effect
        const dialog = new FakeActor({name: 'dialog'});
        actor.add_child(dialog);
        frame();
        checkCorners(actor, surface, 'with a dialog');
        same(actor.last_child.name, 'dialog', 'the dialog stays over them');
        cover(true);
        same(cornerPatches(actor), [], 'covered with a dialog');
        cover(false);
        checkCorners(actor, surface, 'uncovered with a dialog');
        const next = new FakeSurface({name: 'surface2'});
        actor.remove_child(surface);
        actor.add_child(next);
        frame();
        checkCorners(actor, next, 'another surface, added on top');
        windows.disable();
        same(cornerPatches(actor), [], 'gone after disable');
    }],
    ['a covered window has no patches, gets the same ones back, and takes them with it', () => {
        const {windows, laters, frame, open} = squareWindowsHarness();
        const {actor, surface} = open({x: 40, y: 40, width: 700, height: 500});
        frame();
        const patches = checkCorners(actor, surface, 'uncovered');
        const above = open({x: 0, y: 0, width: 900, height: 700}).window;
        frame();
        same([cornerPatches(actor).length, patches.some(p => p.destroyed)], [0, false], 'covered: taken off and kept');
        above.minimized = true;
        above.emit('notify::minimized');
        frame();
        same(checkCorners(actor, surface, 'uncovered again').every(p => patches.includes(p)), true, 'the same four');
        above.minimized = false;
        above.emit('notify::minimized');
        frame();
        actor.emit('destroy');
        same(patches.every(p => p.destroyed), true, 'closed while covered');
        windows.disable();
        same(laters.size, 0, 'disable cancels what is queued');
    }],
    ['a menu, a video wallpaper and another workspace do not hide a window', () => {
        const {windows, frame, open} = squareWindowsHarness();
        const {actor} = open({x: 40, y: 40, width: 700, height: 500});
        const above = open({x: 0, y: 0, width: 900, height: 700}).window;
        const patchesUnder = changes => {
            Object.assign(above, {window_type: 0, title: 'App', workspace: 1}, changes);
            above.emit('position-changed');
            frame();
            return cornerPatches(actor).length;
        };
        same(patchesUnder({window_type: 8}), 4, 'a menu may be see-through');
        same(patchesUnder({}), 0, 'a window');
        same(patchesUnder({title: '@!0,0;BDHF'}), 4, 'a wallpaper, before it is lowered');
        same(patchesUnder({workspace: 2}), 4, 'on another workspace');
        windows.disable();
    }],
    // A corner that was under another window stayed round after it had left,
    // and after the window itself had left fullscreen.
    ['a corner is drawn anew when less of it is hidden, and all of them after an animation', () => {
        const {windows, overview, frame, open} = squareWindowsHarness();
        const {actor, surface, window} = open({x: 40, y: 40, width: 700, height: 500});
        const above = open({x: 600, y: 0, width: 300, height: 300});
        const menu = open({x: 30, y: 30, width: 90, height: 90});
        menu.window.window_type = 8;
        // there all the time, and never over the window
        open({x: 600, y: 0, width: 300, height: 300}).window.workspace = 2;
        frame();
        frame();
        const patches = checkCorners(actor, surface, 'two corners hidden');
        const redrawn = () => {
            patches.forEach(p => (p.redraws = 0));
            frame();
            return patches.filter(p => p.redraws).map(p => `${p.x},${p.y}`).sort().join(' ');
        };
        const moveTo = (other, x, y) => {
            Object.assign(other.window.frame, {x, y});
            other.window.emit('position-changed');
            return redrawn();
        };
        const every = '0,0 0,474 674,0 674,474';
        same(redrawn(), '', 'nothing has changed');
        same(moveTo(above, 610, 10), '', 'still over all of the corner');
        same(moveTo(above, 720, 10), '674,0', 'over less of it');
        same(moveTo(above, 717, 10), '', 'over more of it');
        same(moveTo(above, 740, 65), '674,0', 'the corner is free');
        same(moveTo(above, 750, 65), '', 'it was free');
        same(moveTo(menu, 200, 200), '0,0', 'a menu has left');
        same(moveTo(above, 600, 300), '', 'over another corner');
        overview.visible = true;
        overview.emit('showing');
        same(redrawn(), '674,474', 'the overview shows all of it');
        overview.visible = false;
        overview.emit('hidden');
        same(redrawn(), '', 'hidden again');
        above.window.minimized = true;
        above.window.emit('notify::minimized');
        same(redrawn(), '674,474', 'the window above is minimized');
        above.actor.emit('effects-completed');
        same(redrawn(), every, 'its animation has ended');
        window.emit('size-changed');
        same(redrawn(), every, 'the window itself has changed');
        windows.disable();
    }],
    // The live shell drew these with an endless box: 12 assertions each time.
    // Without a clone GNOME may still paint the window, and then not them.
    ['a hidden window that is uncovered has its patches laid out in the next preview', () => {
        for (const cloned of ['by a preview', 'in the overview']) {
            const {windows, overview, frame, open} = squareWindowsHarness();
            const {actor, surface} = open({x: 40, y: 40, width: 700, height: 500});
            const above = open({x: 0, y: 0, width: 900, height: 700}).window;
            frame();
            const preview = () => {
                const clone = new FakeActor({name: 'preview'});
                clone.source = actor;
                clone.map();
                return clone;
            };
            actor.unmap();
            const first = preview();
            overview.visible = cloned === 'in the overview';
            overview.emit('showing');
            frame();
            same(cornerPatches(actor).length, overview.visible ? 4 : 0, `${cloned}: the overview shows covered windows too`);
            first.destroy();
            overview.visible = false;
            overview.emit('hidden');
            frame();
            same(cornerPatches(actor), [], `${cloned}: covered and hidden`);
            above.frame = {x: 900, y: 0, width: 300, height: 300};
            above.emit('position-changed');
            frame();
            same(cornerPatches(actor).map(p => [p.box, p.opacity]), Array(4).fill([null, 0]), `${cloned}: uncovered, no place yet`);
            preview();
            frame();
            checkCorners(actor, surface, `cloned ${cloned}, uncovered, cloned again`);
            windows.disable();
        }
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
    ['a window that opens hidden does not draw its patches before they have a place', () => {
        const {windows, frame, open} = squareWindowsHarness();
        const {actor, surface} = open({x: 0, y: 0, width: 800, height: 600}, {mapped: false});
        frame();
        same(cornerPatches(actor).map(p => [p.box, p.opacity]), Array(4).fill([null, 0]), 'hidden');
        actor.map();
        frame();
        checkCorners(actor, surface, 'shown');
        windows.disable();
    }],
    ['a resize moves the corners and what they show', () => {
        const {windows, frame, open} = squareWindowsHarness();
        const {actor, window} = open({x: 100, y: 80, width: 800, height: 600});
        frame();
        window.frame = {x: 100, y: 80, width: 1000, height: 700};
        window.buffer = {x: 86, y: 68, width: 1028, height: 728};
        window.emit('size-changed');
        frame();
        const patches = cornerPatches(actor).sort((a, b) => a.y - b.y || a.x - b.x);
        same(patches.map(p => p.box), [[14, 12, 26, 26], [988, 12, 26, 26], [14, 686, 26, 26], [988, 686, 26, 26]], 'patches');
        same(patches.map(({first_child: c}) => [c.x, c.y, c.origin.x, c.origin.y, c.side]),
            [[-14, -12, 14, 12, 26], [-988, -12, 988, 12, 26], [-14, -686, 14, 686, 26], [-988, -686, 988, 686, 26]],
            'the window in them, and the part that counts');
        windows.disable();
    }],
    // A desktop icons menu is known for one only after it is mapped, so its
    // patches have to go again. The live shell logged a warning for each menu.
    ['patches that go when the window gets its size are off before the next layout', () => {
        const {windows, frame, open} = squareWindowsHarness();
        const {actor, window} = open({x: 100, y: 80, width: 200, height: 300});
        frame();
        frame();
        same(cornerPatches(actor).length, 4, 'shown');
        window.customJS_ding = true;
        actor.set_size(220, 300);
        frame();
        same(cornerPatches(actor).length, 4, 'not touched inside the layout');
        frame();
        same(cornerPatches(actor).length, 0, 'gone with the next frame');
        windows.disable();
    }],
    ['a signal that changes nothing asks for no layout and no further frame', () => {
        const {windows, laters, frame, open} = squareWindowsHarness();
        const {actor, window} = open({x: 0, y: 0, width: 800, height: 600});
        actor.add_child(new FakeActor({name: 'dialog'}));
        frame();
        frame();
        window.emit('size-changed');
        for (const [id, callback] of [...laters]) {
            laters.delete(id);
            callback();
        }
        same([actor.needsLayout, laters.size], [false, 0], 'settled');
        windows.disable();
    }],
    ['a window too small for a corner gets no patches until it grows', () => {
        const {windows, frame, open} = squareWindowsHarness();
        const {actor, window} = open({x: 0, y: 0, width: 0, height: 0});
        const attached = [0, 11, 12, 800].map(size => {
            window.frame = window.buffer = {x: 0, y: 0, width: size, height: size};
            window.emit('size-changed');
            frame();
            return [cornerPatches(actor).length, cornerPatches(actor)[0]?.width ?? 0];
        });
        same(attached, [[0, 0], [0, 0], [4, 6], [4, 26]], 'patches and their side');
        windows.disable();
    }],
];
