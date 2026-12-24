/**
 * Wobbly window model (pure): a 4x4 grid of points joined by springs.
 *
 * Only the displacement of each point from its place in the window is kept,
 * so the window itself stays where Mutter puts it and the grid always comes
 * to rest on it. Moving the window by (dx, dy) leaves every point behind by
 * that much, except the grabbed one, and the springs pull them back.
 * The displacement of the surface is the bicubic Bezier of the 16 points.
 */

const N = 4;
const STEP = 0.004;
/** a stalled frame must not become a long burst of steps */
const MAX_DELTA = 0.05;
const REST_DISTANCE = 0.3;
const REST_SPEED = 8;

function bernstein(t) {
    const u = 1 - t;
    return [u * u * u, 3 * u * u * t, 3 * u * t * t, t * t * t];
}

/**
 * @param {number} strength - 1 (stiff) .. 10 (jelly)
 */
export function wobbleParams(strength) {
    const t = (Math.max(1, Math.min(10, strength)) - 1) / 9;
    return {
        spring: 2600 - 2000 * t,
        ground: 120 - 70 * t,
        friction: 20 - 13 * t,
    };
}

export class WobbleModel {
    constructor(strength, limit) {
        this._params = wobbleParams(strength);
        this._limit = limit;
        this._anchor = -1;
        this._ux = new Float64Array(N * N);
        this._uy = new Float64Array(N * N);
        this._vx = new Float64Array(N * N);
        this._vy = new Float64Array(N * N);
        this._fx = new Float64Array(N * N);
        this._fy = new Float64Array(N * N);
        this._rest = 0;
    }

    /** hold the point nearest to (tx, ty), both 0..1 in the window */
    grab(tx, ty) {
        const col = Math.round(Math.max(0, Math.min(1, tx)) * (N - 1));
        const row = Math.round(Math.max(0, Math.min(1, ty)) * (N - 1));
        this._anchor = row * N + col;
    }

    release() {
        this._anchor = -1;
    }

    get settled() {
        for (let i = 0; i < N * N; i++) {
            if (Math.abs(this._ux[i]) > REST_DISTANCE || Math.abs(this._uy[i]) > REST_DISTANCE ||
                Math.abs(this._vx[i]) > REST_SPEED || Math.abs(this._vy[i]) > REST_SPEED)
                return false;
        }
        return true;
    }

    /**
     * Farthest displacement now, as [x, y]. The surface is a Bezier patch, so
     * no point of it goes beyond its control points.
     */
    reach() {
        let x = 0;
        let y = 0;
        for (let i = 0; i < N * N; i++) {
            x = Math.max(x, Math.abs(this._ux[i]));
            y = Math.max(y, Math.abs(this._uy[i]));
        }
        return [x, y];
    }

    /** drop what is left of the motion */
    settle() {
        for (const a of [this._ux, this._uy, this._vx, this._vy])
            a.fill(0);
    }

    windowMoved(dx, dy) {
        const l = this._limit;
        for (let i = 0; i < N * N; i++) {
            if (i === this._anchor)
                continue;
            this._ux[i] = Math.max(-l, Math.min(l, this._ux[i] - dx));
            this._uy[i] = Math.max(-l, Math.min(l, this._uy[i] - dy));
        }
    }

    /** @param {number} seconds - time since the last call */
    advance(seconds) {
        this._rest += Math.min(MAX_DELTA, Math.max(0, seconds));
        while (this._rest >= STEP) {
            this._rest -= STEP;
            this._step();
        }
    }

    _step() {
        const {spring, ground, friction} = this._params;
        const {_ux: ux, _uy: uy, _vx: vx, _vy: vy, _fx: fx, _fy: fy} = this;
        for (let i = 0; i < N * N; i++) {
            fx[i] = -ground * ux[i] - friction * vx[i];
            fy[i] = -ground * uy[i] - friction * vy[i];
        }
        const join = (a, b) => {
            const x = spring * (ux[b] - ux[a]);
            const y = spring * (uy[b] - uy[a]);
            fx[a] += x;
            fy[a] += y;
            fx[b] -= x;
            fy[b] -= y;
        };
        for (let row = 0; row < N; row++) {
            for (let col = 0; col < N; col++) {
                const i = row * N + col;
                if (col < N - 1)
                    join(i, i + 1);
                if (row < N - 1)
                    join(i, i + N);
            }
        }
        for (let i = 0; i < N * N; i++) {
            if (i === this._anchor) {
                ux[i] = uy[i] = vx[i] = vy[i] = 0;
                continue;
            }
            vx[i] += fx[i] * STEP;
            vy[i] += fy[i] * STEP;
            ux[i] += vx[i] * STEP;
            uy[i] += vy[i] * STEP;
        }
    }

    /**
     * Displacements of a (tiles + 1)² mesh, row by row, as x, y pairs.
     *
     * @param {number} tiles - mesh tiles per side
     * @param {Float64Array} out - 2 * (tiles + 1)² numbers
     */
    mesh(tiles, out) {
        if (this._basisTiles !== tiles) {
            this._basisTiles = tiles;
            this._basis = Array.from({length: tiles + 1}, (_, i) => bernstein(i / tiles));
        }
        let k = 0;
        for (let j = 0; j <= tiles; j++) {
            const by = this._basis[j];
            for (let i = 0; i <= tiles; i++) {
                const bx = this._basis[i];
                let x = 0;
                let y = 0;
                for (let row = 0; row < N; row++) {
                    for (let col = 0; col < N; col++) {
                        const w = by[row] * bx[col];
                        x += w * this._ux[row * N + col];
                        y += w * this._uy[row * N + col];
                    }
                }
                out[k++] = x;
                out[k++] = y;
            }
        }
        return out;
    }
}
