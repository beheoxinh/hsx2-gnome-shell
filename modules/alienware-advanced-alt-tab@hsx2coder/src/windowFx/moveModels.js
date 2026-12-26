/**
 * How a dragged window answers to its own speed (pure): springs for the
 * effects that turn or scale it, and the sparks it leaves behind. The wobbly
 * mesh has its own model in wobble.js.
 */

/** longest step of a simulation, s: one per frame at 240 Hz */
const MAX_STEP = 0.005;
/** a stalled frame must not become a long burst of steps */
const MAX_DELTA = 0.05;
/** seconds over which the speed is averaged: frames and mouse reports differ */
const SMOOTH = 0.045;
/** drag a spring gains per second without a hand, 1/s²: a very bouncy one would swing on unseen for long */
const TIRING = 2;

/**
 * Cut the time since the last frame into equal steps. Steps of a fixed length
 * would not fit the frames: now and then one frame would get two of them,
 * which looks like a stutter.
 *
 * @param {number} seconds
 * @param {Function} step - called with the length of each step
 */
export function inSteps(seconds, step) {
    const time = Math.min(MAX_DELTA, seconds);
    const count = Math.ceil(time / MAX_STEP);
    for (let i = 0; i < count; i++)
        step(time / count);
}

const clamp = (v, limit) => Math.max(-limit, Math.min(limit, v));
/** as clamp(), but gets there gently */
const softLimit = (v, limit) => limit * Math.tanh(v / limit);

export class Spring {
    /**
     * @param {number} frequency - swings per second
     * @param {number} damping - 1 does not overshoot, 0 never stops
     * @param {number} rest - distance that nobody can see
     */
    constructor(frequency, damping, rest) {
        const omega = 2 * Math.PI * frequency;
        this._pull = omega * omega;
        this._drag = 2 * damping * omega;
        this._restSize = rest;
        this.value = 0;
        this.speed = 0;
        this.target = 0;
    }

    /**
     * @param {number} seconds - since the last frame
     * @param {number} free - seconds since the window was let go
     */
    advance(seconds, free = 0) {
        const drag = this._drag + TIRING * free;
        inSteps(seconds, time => {
            this.speed += (this._pull * (this.target - this.value) - drag * this.speed) * time;
            this.value += this.speed * time;
        });
    }

    get settled() {
        return Math.abs(this.target - this.value) < this._restSize && Math.abs(this.speed) < 10 * this._restSize;
    }
}

/** Speed of the window in px/s, from its steps. */
export class Speed {
    constructor() {
        this.x = 0;
        this.y = 0;
        this._dx = 0;
        this._dy = 0;
    }

    moved(dx, dy) {
        this._dx += dx;
        this._dy += dy;
    }

    /** also false for a step that no frame has counted yet */
    get still() {
        return !this.x && !this.y && !this._dx && !this._dy;
    }

    advance(seconds) {
        if (seconds <= 0)
            return;
        const share = 1 - Math.exp(-seconds / SMOOTH);
        this.x += (this._dx / seconds - this.x) * share;
        this.y += (this._dy / seconds - this.y) * share;
        this._dx = 0;
        this._dy = 0;
        // or it would halve for ever
        if (Math.hypot(this.x, this.y) < 1)
            this.x = this.y = 0;
    }
}

/**
 * Hangs from the pointer: the speed drags at the middle of the window, which
 * turns it around the grabbed point.
 *
 * @param {Speed} speed
 * @param {number} strength - 1..10
 * @param {number} limit - degrees it never goes beyond
 * @param {number[]} grab - grabbed point, 0..1 in the window
 * @param {number[]} size - width, height
 * @returns {number} degrees, clockwise
 */
export function pendulumAngle({x, y}, strength, limit, [tx, ty], [width, height]) {
    const long = Math.max(width, height);
    const across = (0.5 - tx) * width / long;
    const down = (0.5 - ty) * height / long;
    // grabbed in the middle it would not turn at all
    const lever = Math.max(Math.abs(down), 0.2) * (down < 0 ? -1 : 1);
    return softLimit(0.0035 * strength * (lever * x - across * y), limit);
}

/** @returns {number[]} degrees around x and y: the side in front dips away */
export function tiltAngles({x, y}, strength, limit) {
    return [-y, x].map(v => softLimit(0.002 * strength * v, limit));
}

/**
 * One direction of a window made of rubber: the end behind has a weight and is
 * pulled along by a spring, so it starts late and swings past the window when
 * that stops. It never moves against the hand.
 */
export class Drag extends Spring {
    /**
     * @param {number} frequency - as for Spring
     * @param {number} damping - as for Spring
     * @param {number} limit - farthest the end stays behind, px
     */
    constructor(frequency, damping, limit) {
        super(frequency, damping, 0.3);
        this.limit = limit;
    }

    moved(step) {
        this.value = clamp(this.value - step, this.limit);
    }
}

const MAX_SPARKS = 160;

/** Sparks that fly off the edges a moving window leaves behind. */
export class Sparks {
    /**
     * @param {{amount: number, life: number, speed: number, gravity: number}} options
     *   - how many per 100 px of the way, ms, px/s and px/s²
     * @param {number} size - px across at the start
     * @param {Function} random - 0..1
     */
    constructor({amount, life, speed, gravity}, size, random = Math.random) {
        this._perPx = amount / 100;
        this._life = life / 1000;
        this._speed = speed;
        this._gravity = gravity;
        this._size = size;
        this._random = random;
        this._owed = 0;
        this.live = [];
    }

    /**
     * @param {{x: number, y: number, width: number, height: number}} rect - the
     *   window after the step
     * @param {number} dx - the step
     * @param {number} dy
     */
    windowMoved({x, y, width, height}, dx, dy) {
        const distance = Math.hypot(dx, dy);
        this._owed = Math.min(this._owed + distance * this._perPx, MAX_SPARKS);
        const random = this._random;
        // the edge behind is hit more often the more the window moves away from it
        const upright = Math.abs(dx) * height;
        const flat = Math.abs(dy) * width;
        for (; this._owed >= 1; this._owed--) {
            if (this.live.length >= MAX_SPARKS)
                this.live.shift();
            const side = random() * (upright + flat) < upright;
            const back = random();
            this.live.push({
                x: side ? x + (dx > 0 ? 0 : width) - back * dx : x + random() * width,
                y: side ? y + random() * height : y + (dy > 0 ? 0 : height) - back * dy,
                vx: this._speed * (random() - 0.5 - 0.65 * dx / distance),
                vy: this._speed * (random() - 0.5 - 0.65 * dy / distance),
                age: 0,
                life: this._life * (0.5 + 0.5 * random()),
                size: this._size * (0.5 + 0.5 * random()),
            });
        }
    }

    advance(seconds) {
        const t = Math.min(MAX_DELTA, Math.max(0, seconds));
        this.live = this.live.filter(s => {
            s.age += t / s.life;
            s.vy += this._gravity * t;
            s.x += s.vx * t;
            s.y += s.vy * t;
            return s.age < 1;
        });
    }

    /** @returns {number[]|null} x1, y1, x2, y2 around all of them */
    bounds() {
        if (!this.live.length)
            return null;
        const box = [Infinity, Infinity, -Infinity, -Infinity];
        for (const {x, y, size} of this.live) {
            box[0] = Math.min(box[0], x - size);
            box[1] = Math.min(box[1], y - size);
            box[2] = Math.max(box[2], x + size);
            box[3] = Math.max(box[3], y + size);
        }
        return box;
    }
}
