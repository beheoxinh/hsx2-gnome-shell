// Unit test: when a move effect on a dragged window ends, with fake actors and
// laters; no Shell or Clutter, only the source text.
import GLib from 'gi://GLib';

const SOURCE = 'modules/alienware-advanced-alt-tab@hsx2coder/src/windowFx/windowMoves.js';

const same = (a, b, msg) => {
    if (JSON.stringify(a) !== JSON.stringify(b))
        throw new Error(`${msg}: ${JSON.stringify(a)} !== ${JSON.stringify(b)}`);
};

class FakeActor {
    constructor() {
        this.box = {x1: 0, y1: 0, x2: 600, y2: 400};
        this.handlers = [];
    }

    get x() { return this.box.x1; }
    get y() { return this.box.y1; }
    get width() { return this.box.x2 - this.box.x1; }
    get height() { return this.box.y2 - this.box.y1; }

    get_allocation_box() {
        return this.box;
    }

    get_transition() {
        return null;
    }

    connectObject(...args) {
        for (let i = 0; i + 1 < args.length; i += 2)
            this.handlers.push([args[i], args[i + 1]]);
    }

    disconnectObject() {
        this.handlers = [];
    }

    allocate(x, y, width = this.width, height = this.height) {
        this.box = {x1: x, y1: y, x2: x + width, y2: y + height};
        this.handlers.filter(([signal]) => signal === 'notify::allocation').forEach(([, run]) => run());
    }
}

/** a window that is being dragged, with an effect that is on */
function drag({windowResized} = {}) {
    const code = new TextDecoder().decode(GLib.file_get_contents(SOURCE)[1])
        .replace(/^import .*$/gm, '').replace(/^export /gm, '');
    const laters = [], removed = [];
    let count = 0;
    const startMove = () => {
        const id = ++count;
        return {windowMoved() {}, grab() {}, release() {}, remove: () => removed.push(id),
            ...windowResized && {windowResized}};
    };
    const WindowMoves = new Function('GLib', 'Meta', 'St', 'Main', 'pickEffect', 'startMove', 'global',
        `${code}\nreturn WindowMoves;`)(
        {SOURCE_REMOVE: false},
        {GrabOp: {MOVING: 1}, LaterType: {BEFORE_REDRAW: 0}},
        {Settings: {get: () => ({enable_animations: true})}},
        {},
        () => ({id: 'trail', options: {}, effect: {}}),
        startMove,
        {get_pointer: () => [10, 10], compositor: {get_laters: () => ({add: (_type, run) => laters.push(run)})}});
    const moves = new WindowMoves({get_int: () => 5}, {before() {}, after() {}, busy: () => false});
    const actor = new FakeActor();
    const rect = {x: 0, y: 0, width: 600, height: 400};
    actor.metaWindow = {get_frame_rect: () => rect, get_buffer_rect: () => rect, get_compositor_private: () => actor};
    const grab = () => moves._begin(actor.metaWindow, 1);
    grab();
    actor.allocate(20, 10);
    return {moves, actor, removed, grab, frame: () => laters.splice(0).forEach(run => run())};
}

export default [
    // Clutter logged "CLUTTER_IS_ACTOR (self)" for the clone it was allocating
    ['a resize in the middle of a drag ends the effect after the layout, not inside it', () => {
        const {actor, removed, frame} = drag();
        actor.allocate(0, 0, 900, 700);
        same(removed, [], 'inside the layout');
        frame();
        same(removed, [1], 'before the next one');
    }],
    ['what is queued for an effect does not end the one that came after it', () => {
        const {moves, actor, removed, grab, frame} = drag();
        actor.allocate(0, 0, 900, 700);
        moves.drop(actor);
        grab();
        actor.allocate(30, 10);
        frame();
        same(removed, [1], 'only the first');
    }],
    ['an effect that can follow a resize stays', () => {
        const sizes = [];
        const {actor, removed, frame} = drag({windowResized: (...size) => sizes.push(size)});
        actor.allocate(0, 0, 900, 700);
        frame();
        same([sizes, removed], [[[900, 700]], []], 'told of the new size');
    }],
];
