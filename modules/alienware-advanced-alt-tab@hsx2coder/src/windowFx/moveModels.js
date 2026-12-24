/**
 * How a dragged window answers to its own speed (pure): springs for the
 * effects that turn or scale it, and the sparks it leaves behind. The wobbly
 * mesh has its own model in wobble.js.
 */

const STEP = 0.004;
/** a stalled frame must not become a long burst of steps */
const MAX_DELTA = 0.05;
/** seconds over which the speed is averaged: frames and mouse reports differ */
const SMOOTH = 0.045;

const clamp = (v, limit) => Math.max(-limit, Math.min(limit, v));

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
        this._time = 0;
        this.value = 0;
        this.speed = 0;
        this.target = 0;
    }

    advance(seconds) {
        this._time += Math.min(MAX_DELTA, Math.max(0, seconds));
        while (this._time >= STEP) {
            this._time -= STEP;
            this.speed += (this._pull * (this.target - this.value) - this._drag * this.speed) * STEP;
            this.value += this.speed * STEP;
        }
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
 * @param {number[]} grab - grabbed point, 0..1 in the window
 * @param {number[]} size - width, height
 * @returns {number} degrees, clockwise
 */
export function pendulumAngle({x, y}, strength, [tx, ty], [width, height]) {
    const long = Math.max(width, height);
    const across = (0.5 - tx) * width / long;
    const down = (0.5 - ty) * height / long;
    // grabbed in the middle it would not turn at all
    const lever = Math.max(Math.abs(down), 0.2) * (down < 0 ? -1 : 1);
    return clamp(0.0035 * strength * (lever * x - across * y), 4 + 2.4 * strength);
}

/** @returns {number[]} degrees around x and y: the side in front dips away */
export function tiltAngles({x, y}, strength) {
    const limit = 5 + 2 * strength;
    return [clamp(-0.002 * strength * y, limit), clamp(0.002 * strength * x, limit)];
}

/** @returns {number[]} how much longer the window gets along x and y, 0 is not at all */
export function rubberStretch({x, y}, strength) {
    const limit = 0.05 + 0.03 * strength;
    return [x, y].map(v => Math.min(0.00002 * strength * Math.abs(v), limit));
}

/** scale of a window that is held up */
export const liftScale = strength => 1 + 0.008 * strength;

const MAX_SPARKS = 160;
const SPARK_LIFE = 0.75;
const GRAVITY = 160;

/** Sparks that fly off the edges a moving window leaves behind. */
export class Sparks {
    /**
     * @param {number} strength - 1..10, how many
     * @param {number} size - px across at the start
     * @param {Function} random - 0..1
     */
    constructor(strength, size, random = Math.random) {
        this._perPx = 0.035 * strength;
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
                vx: (random() - 0.5) * 140 - 90 * dx / distance,
                vy: (random() - 0.5) * 140 - 90 * dy / distance,
                age: 0,
                life: SPARK_LIFE * (0.5 + 0.5 * random()),
                size: this._size * (0.5 + 0.5 * random()),
            });
        }
    }

    advance(seconds) {
        const t = Math.min(MAX_DELTA, Math.max(0, seconds));
        this.live = this.live.filter(s => {
            s.age += t / s.life;
            s.vy += GRAVITY * t;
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
