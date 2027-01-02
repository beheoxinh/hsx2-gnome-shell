// Unit tests: TaskbarItemContainer while it is being destroyed, with a fake
// DashItemContainer and fake actors; no Shell or Clutter, only the source text.
import GLib from 'gi://GLib';

const SOURCE = 'modules/alienware-dash-to-panel@hsx2coder/taskbar.js';

class FakeActor {
    constructor() {
        this.handlers = [];
        this.opacity = 255;
    }

    connect(signal, callback) {
        this.handlers.push([signal, callback]);
        return this.handlers.length;
    }

    emitDestroy() {
        for (const [signal, callback] of [...this.handlers])
            if (signal === 'destroy') callback(this);
    }
}

// dash.js: the base class destroys the child from a handler of its own, and
// that handler is connected before any handler a subclass adds.
class FakeDashItemContainer extends FakeActor {
    _init() {
        this.child = null;
        this.connect('destroy', () => this.child?.destroy());
    }

    setChild(actor) {
        if (this.child === actor) return;
        this.child?.destroy();
        this.child = actor;
    }
}

class FakeChild extends FakeActor {
    // Clutter emits 'destroy' first and unmaps afterwards; unmapping the actor
    // under the pointer is what delivers the leave-event.
    destroy() {
        this.emitDestroy();
        this.onUnmap?.();
    }
}

function load() {
    const text = new TextDecoder().decode(GLib.file_get_contents(SOURCE)[1]);
    const from = text.indexOf('export const TaskbarItemContainer');
    const to = text.indexOf('const DragPlaceholderItem');
    const code = text.slice(from, to).replace('export const', 'const');
    const animated = [];
    const Container = new Function('GObject', 'Dash', 'Utils', 'SETTINGS', 'iconAnimationSettings',
        `${code}\nreturn TaskbarItemContainer;`)(
        {registerClass: (_meta, klass) => klass},
        {DashItemContainer: FakeDashItemContainer},
        {stopAnimations() {}, animate: actor => animated.push(actor)},
        {get_boolean: () => false},
        {duration: 160, zoom: 1.25});
    const create = () => {
        const item = new Container();
        item._init();
        item._dtpPanel = {geom: {vertical: false}};
        return item;
    };
    return {create, animated};
}

export function run({assertEqual: eq}) {
    return [
        ['unit: a leave-event from the dying child starts no animation on the item', () => {
            const {create, animated} = load();
            const item = create(), child = new FakeChild();
            item.setChild(child);
            child.onUnmap = () => item.stretch(0);
            item.stretch(5);
            eq(animated.length, 1, 'a live item animates');
            item.emitDestroy();
            eq(animated.length, 1, 'no transition on an item that is being destroyed');
        }],
        ['unit: replacing the child leaves the item animated', () => {
            const {create, animated} = load();
            const item = create(), next = new FakeChild();
            item.setChild(new FakeChild());
            item.setChild(next);
            item.stretch(5);
            eq(animated.length, 1);
        }],
    ];
}
