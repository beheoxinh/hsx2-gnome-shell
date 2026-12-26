/**
 * Wobbly window model (pure): a 4x4 grid of points joined by springs.
 *
 * Only the displacement of each point from its place in the window is kept,
 * so the window itself stays where Mutter puts it and the grid always comes
 * to rest on it. Moving the window by (dx, dy) leaves every point behind by
 * that much and the springs pull them back.
 * The displacement of the surface is the bicubic Bezier of the 16 points.
 *
 * What is held is a point of the surface, not one of the 16: those pull at the
 * surface from outside, so holding the nearest one lets the window slip away
 * under the pointer.
 */

import {inSteps} from './moveModels.js';

const N = 4;
const REST_DISTANCE = 0.3;
const REST_SPEED = 8;
/** seconds in which a point grabbed on the move gets under the pointer */
const CATCH_UP = 0.05;

function bernstein(t) {
    const u = 1 - t;
    return [u * u * u, 3 * u * u * t, 3 * u * t * t, t * t * t];
}

export class WobbleModel {
    /**
     * @param {{stiffness: number, damping: number}} options - 0 (jelly) .. 100
     * @param {number} limit - farthest a point may be left behind, px
     */
    constructor({stiffness, damping}, limit) {
        this._params = {
            spring: 600 + 20 * stiffness,
            ground: 50 + 0.7 * stiffness,
            friction: 7 + 0.13 * damping,
        };
        this._limit = limit;
        // the held point: its share of each of the 16, and where it still is
        this._weights = null;
        this._heldX = 0;
        this._heldY = 0;
        this._ux = new Float64Array(N * N);
        this._uy = new Float64Array(N * N);
        this._vx = new Float64Array(N * N);
        this._vy = new Float64Array(N * N);
        this._fx = new Float64Array(N * N);
        this._fy = new Float64Array(N * N);
    }

    /** hold the point (tx, ty), both 0..1 in the window */
    grab(tx, ty) {
        const [bx, by] = [tx, ty].map(bernstein);
        this._weights = by.flatMap(y => bx.map(x => x * y));
        this._square = this._weights.reduce((sum, w) => sum + w * w, 0);
        // a window that still swings must not jump under the pointer
        this._heldX = this._at(this._ux);
        this._heldY = this._at(this._uy);
    }

    release() {
        this._weights = null;
        this._heldX = this._heldY = 0;
    }

    /** the held point of the surface, for one of the arrays */
    _at(values) {
        return this._weights.reduce((sum, w, i) => sum + w * values[i], 0);
    }

    /** the smallest change of `values` that puts the held point at `goal` */
    _pin(values, goal) {
        const off = (goal - this._at(values)) / this._square;
        for (let i = 0; i < N * N; i++)
            values[i] += off * this._weights[i];
    }

    _pinPlace() {
        if (!this._weights)
            return;
        this._pin(this._ux, this._heldX);
        this._pin(this._uy, this._heldY);
    }

    get settled() {
        if (Math.abs(this._heldX) > REST_DISTANCE || Math.abs(this._heldY) > REST_DISTANCE)
            return false;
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
        this._heldX = this._heldY = 0;
    }

    windowMoved(dx, dy) {
        const l = this._limit;
        for (let i = 0; i < N * N; i++) {
            this._ux[i] = Math.max(-l, Math.min(l, this._ux[i] - dx));
            this._uy[i] = Math.max(-l, Math.min(l, this._uy[i] - dy));
        }
        this._pinPlace();
    }

    /** @param {number} seconds - time since the last call */
    advance(seconds) {
        inSteps(seconds, time => this._step(time));
    }

    _step(time) {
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
            vx[i] += fx[i] * time;
            vy[i] += fy[i] * time;
        }
        if (this._weights) {
            this._pin(vx, 0);
            this._pin(vy, 0);
        }
        for (let i = 0; i < N * N; i++) {
            ux[i] += vx[i] * time;
            uy[i] += vy[i] * time;
        }
        const left = Math.exp(-time / CATCH_UP);
        this._heldX *= left;
        this._heldY *= left;
        this._pinPlace();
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
