// Unit: exercise the real PreviewMenu peek timers and disable path, no Shell or compositor.
import GLib from 'gi://GLib';

const [, bytes] = GLib.file_get_contents('modules/alienware-dash-to-panel@hsx2coder/windowPreview.js');
const source = new TextDecoder().decode(bytes);
const body = source.slice(source.indexOf('  class PreviewMenu extends'), source.indexOf('\n  },', source.indexOf('    _restorePeekedWindowStack()')) + 4);

function setup(remote = false) {
    const pending = new Map();
    const timers = {
        add([key, , cb]) { pending.set(key, cb); },
        remove(key) { pending.delete(key); },
        destroy() { pending.clear(); },
    };
    const workspaces = [0, 1].map(i => ({index: () => i, list_windows: () => []}));
    let current = workspaces[0];
    function actor(parent = group()) {
        return {
            parent, visible: false, calls: [], is_destroyed() { return !!this.dead; },
            get_parent() {
                if (this.dead)
                    throw new Error('disposed actor queried');
                return this.parent;
            },
            show() { this.calls.push('show'); this.visible = true; },
            hide() { this.calls.push('hide'); this.visible = false; },
        };
    }
    function group() {
        return {
            raised: 0, restored: [],
            get_children: () => [other.actor, target.actor],
            set_child_above_sibling() { this.raised++; },
            set_child_at_index(_actor, index) { this.restored.push(index); },
        };
    }
    const ws = workspaces[Number(remote)];
    function makeWindow(minimized) {
        return {minimized, actor: actor(), get_workspace: () => ws,
            get_compositor_private() { return this.actor; }, is_on_all_workspaces: () => false};
    }
    const target = makeWindow(true), other = makeWindow(false);
    ws.list_windows = () => [other, target];
    const Utils = {
        getCurrentWorkspace: () => current, getAllMetaWindows: () => ws.list_windows(),
        animateWindowOpacity: (wa, opts) => wa.calls.push(opts.opacity),
    };
    const Main = {sessionMode: {hasWorkspaces: true}, layoutManager: {untrackChrome() {}, removeChrome() {}}};
    const SETTINGS = {get_boolean: () => true, get_int: () => 42};
    const Menu = new Function('St', 'Main', 'Utils', 'SETTINGS', `
        const T1=1, T2=2, T3=3, T4=4, getTweenOpts = opts => opts;
        return ${body};`)({Widget: class {}}, Main, Utils, SETTINGS);
    const menu = new Menu();
    Object.assign(menu, {_timeoutsHandler: timers, _signalsHandler: {destroy() {}},
        _peekedWindow: null, peekInitialWorkspaceIndex: -1,
        _switchToWorkspaceImmediate: index => { current = workspaces[index]; }});
    function fire() {
        const cb = pending.get(3);
        if (!cb)
            throw new Error('missing peek timeout');
        pending.delete(3);
        cb();
    }
    menu.requestPeek(target);
    return {menu, target, other, pending, fire, actor, group, Main, workspace: () => current.index()};
}

// Unit: real assignWindow, _addClone, _getWindowCloneBin and destroy, fake Clutter and GLib.
function previewFixture() {
    const pending = new Map();
    let nextId = 0;
    const clock = {
        timeout_add(_priority, _delay, cb) { pending.set(++nextId, cb); return nextId; },
        source_remove(id) { pending.delete(id); },
    };
    function tick() {
        const [id, cb] = pending.entries().next().value;
        pending.delete(id);
        cb();
    }
    class Widget {
        children = [];
        constructor(props) { Object.assign(this, props); }
        get_children() { return [...this.children]; }
        add_child(child) { this.children.push(child); child.parent = this; }
        destroy_all_children() {
            for (const child of this.get_children())
                child.destroy();
        }
        destroy() {
            this.parent?.children.splice(this.parent.children.indexOf(this), 1);
            this.destroy_all_children();
            this.destroyed = true;
        }
    }
    const Utils = {
        animate(actor, opts) { actor.opacity = opts.opacity; actor.complete = opts.onComplete; },
        stopAnimations(actor) { actor.complete = null; },
    };
    const start = source.indexOf('  class Preview extends');
    const previewBody = source.slice(start, source.indexOf('\n  },', start) + 4);
    const Preview = new Function('St', 'Clutter', 'GLib', 'Utils', `
        const getTweenOpts = opts => opts;
        return ${previewBody};`)({Widget}, {Clone: Widget, BinLayout: class {}}, clock, Utils);
    const preview = Object.assign(new Preview(), {
        _previewBin: new Widget(), _previewMenu: {opened: true, updatePosition() {}},
        _resizeClone() {}, _updateHeader() { this.title = this.window.title; },
    });
    const makeWindow = (title, actor = null) => ({
        title, actor, get_compositor_private() { return this.actor; },
        get_frame_rect: () => ({}), get_buffer_rect: () => ({}),
    });
    const a = makeWindow('A', {}), b = makeWindow('B'), c = makeWindow('C', {});
    preview.assignWindow(a);
    const bins = preview._previewBin.children;
    return {preview, a, b, c, bins, old: bins[0], tick, pending};
}

export function run({assertEqual: eq}) {
    return [
        ['unit: preview never shows A under B after all twenty actor retries', () => {
            const h = previewFixture();
            h.preview.assignWindow(h.b, true);
            for (let i = 0; i < 20; i++)
                h.tick();
            eq(h.pending.size, 0);
            eq(h.preview.title, 'B');
            eq(h.bins.length, 0, 'old clone still attached after timeout');
            eq(h.old.destroyed, true);
        }],
        ['unit: preview drops A immediately and attaches only B once it is ready', () => {
            const h = previewFixture();
            h.preview.assignWindow(h.b, true);
            eq(h.bins.length, 0, 'A visible while waiting for B');
            h.tick();
            h.b.actor = {};
            h.tick();
            eq(h.pending.size, 0);
            eq(h.bins.length, 1);
            eq(h.bins[0].children[0].source, h.b.actor);
        }],
        ['unit: immediate compositor actor preserves preview crossfade', () => {
            const h = previewFixture();
            h.preview.assignWindow(h.c, true);
            eq(h.bins.length, 2);
            eq(h.old.opacity, 0);
            h.old.complete();
            eq(h.bins.length, 1);
            eq(h.bins[0].children[0].source, h.c.actor);
            eq(h.pending.size, 0);
        }],
        ['unit: close or reassign to C cancels B retry without holding A', () => {
            for (const close of [false, true]) {
                const h = previewFixture();
                h.preview.assignWindow(h.b);
                eq(h.pending.size, 1);
                if (close) {
                    h.preview._previewMenu.opened = false;
                    h.preview._onDestroy();
                } else {
                    h.preview.assignWindow(h.c);
                }
                eq(h.pending.size, 0);
                eq(h.old.destroyed, true);
                eq(h.bins.length, close ? 0 : 1);
                if (!close)
                    eq(h.bins[0].children[0].source, h.c.actor);
            }
        }],
        ['unit: assigning a missing actor interrupts both sides of a running crossfade', () => {
            const h = previewFixture();
            h.preview.assignWindow(h.c, true);
            const outgoing = [...h.bins];
            h.preview.assignWindow(h.b, true);
            eq(h.bins.length, 0);
            for (const bin of outgoing)
                eq(bin.destroyed, true);
            h.preview._onDestroy();
            eq(h.pending.size, 0);
        }],
        ['unit: app spread restores a normal window and siblings on disable', () => {
            const h = setup();
            h.target.minimized = false;
            h.Main.sessionMode.hasWorkspaces = false;
            h.target.get_workspace = () => null;
            h.fire();
            h.menu.disable();
            eq(h.target.actor.calls.join(), '255,255');
            eq(h.other.actor.calls.join(), '42,255');
            eq(h.target.actor.parent.restored.join(), '1');
            eq(h.menu._peekedWindow, null);
            eq(h.pending.size, 0);
        }],
        ['unit: peek raises and shows, then restores the same minimized actor and workspace', () => {
            const h = setup(true);
            h.fire();
            eq(h.workspace(), 1);
            h.fire();
            const a = h.target.actor;
            eq(a.parent.raised, 1);
            eq(a.visible, true);
            eq(h.other.actor.calls.join(), '42');
            h.menu._endPeek();
            eq(a.calls.join(), 'show,hide');
            eq(a.parent.restored.join(), '1');
            eq(h.workspace(), 0);
            eq(h.other.actor.calls.join(), '42,255');
        }],
        ['unit: target detached at delayed focus never raises or dims other windows', () => {
            const h = setup(true);
            h.fire();
            h.target.actor.parent = null;
            h.fire();
            eq(h.target.actor.calls.length, 0);
            eq(h.other.actor.calls.includes(42), false);
        }],
        ['unit: reparenting restores visibility but not an index from another group', () => {
            for (const detached of [false, true]) {
                const h = setup();
                h.fire();
                const a = h.target.actor;
                const original = a.parent;
                a.parent = detached ? null : h.group();
                h.menu.endPeekHere();
                eq(original.restored.length, 0);
                eq(a.parent?.restored.length ?? 0, 0);
                eq(a.visible, false);
            }
        }],
        ['unit: a compositor replacement never inherits a pending peek', () => {
            for (const remote of [false, true]) {
                const h = setup(remote);
                if (remote)
                    h.fire();
                h.target.actor.dead = true;
                h.target.actor = h.actor();
                h.fire();
                eq(h.target.actor.calls.length, 0);
                eq(h.target.actor.parent.raised, 0);
                eq(h.other.actor.calls.includes(42), false);
            }
        }],
        ['unit: unmanaged target during workspace switch never leaves siblings dimmed', () => {
            const h = setup(true);
            h.fire();
            h.target.actor = null;
            h.target.get_workspace = () => null;
            h.fire();
            h.menu._endPeek();
            eq(h.workspace(), 0);
            eq(h.other.actor.calls.includes(42), false);
        }],
        ['unit: destroyed actor is not read on delayed focus or stack restore', () => {
            for (const remote of [false, true]) {
                const h = setup(remote);
                h.fire();
                h.target.actor.dead = true;
                if (remote)
                    h.fire();
                h.menu._endPeek();
                eq(h.target.actor.calls.join(), remote ? '' : 'show');
            }
        }],
        ['unit: replacement or null owner hides only the original temporarily shown actor', () => {
            for (const replace of [false, true]) {
                const h = setup();
                h.fire();
                const original = h.target.actor;
                const next = replace ? h.actor() : null;
                h.target.actor = next;
                h.menu._endPeek();
                eq(original.visible, false);
                eq(original.calls.join(), 'show,hide');
                eq(original.parent.restored.length, 0);
                eq(next?.calls.length ?? 0, 0);
            }
        }],
        ['unit: a window unminimized during peek remains visible after replacement', () => {
            const h = setup();
            h.fire();
            const original = h.target.actor;
            h.target.minimized = false;
            h.target.actor = h.actor();
            h.menu._endPeek();
            eq(original.visible, true);
            eq(original.calls.join(), 'show');
            eq(h.target.actor.calls.length, 0);
        }],
        ['unit: replacement actor cannot inherit a saved index or a hide', () => {
            const h = setup();
            h.fire();
            h.target.actor.dead = true;
            h.target.actor = h.actor();
            h.menu._endPeek();
            eq(h.target.actor.parent.restored.length, 0);
            eq(h.target.actor.calls.length, 0);
        }],
        ['unit: detached before first timer or missing from parent never starts peek', () => {
            for (const detached of [false, true]) {
                const h = setup(true);
                if (detached)
                    h.target.actor.parent = null;
                else
                    h.target.actor.parent.get_children = () => [h.other.actor];
                h.fire();
                eq(h.workspace(), 0);
                eq(h.pending.size, 0);
            }
        }],
        ['unit: unmanaged after focus still restores dimmed siblings on the original workspace', () => {
            const h = setup();
            h.fire();
            h.target.actor = null;
            h.target.get_workspace = () => null;
            h.menu._endPeek();
            eq(h.other.actor.calls.join(), '42,255');
        }],
        ['unit: leaving a live peek for a detached target restores the old dimming', () => {
            const h = setup();
            h.fire();
            h.other.actor.parent = null;
            h.menu.requestPeek(h.other);
            eq(h.target.actor.calls.join(), 'show,hide');
            eq(h.other.actor.calls.join(), '42,255');
            eq(h.menu._peekedWindow, null);
        }],
        ['unit: disable drops delayed focus and cannot rearm a peek', () => {
            const h = setup(true);
            h.fire();
            eq(h.pending.size, 1);
            h.menu.disable();
            eq(h.pending.size, 0);
            eq(h.workspace(), 0);
            h.menu.requestPeek(h.target);
            eq(h.pending.size, 0);
        }],
    ];
}
