/** Things that are expensive to make, lent out by size and kept for a while. */

import GLib from 'gi://GLib';

export class TexturePool {
    /**
     * @param {Function} make - (width, height, context) => a new one
     * @param {{most: number, seconds: number}} keep - how many wait to be used
     *   again, and for how long after the last one came back
     */
    constructor(make, {most, seconds}) {
        this._make = make;
        this._most = most;
        this._seconds = seconds;
        // {texture, width, height}, the one that waits longest first
        this._waiting = [];
        this._timeoutId = 0;
    }

    /** @returns {{texture: object, width: number, height: number}} for give() */
    take(width, height, context) {
        // the last one that came back is the most likely to be in the GPU's cache
        const i = this._waiting.findLastIndex(t => t.width === width && t.height === height);
        if (i >= 0)
            return this._waiting.splice(i, 1)[0];
        return {texture: this._make(width, height, context), width, height};
    }

    /** nobody draws into it or shows it any more */
    give(lent) {
        this._waiting.push(lent);
        if (this._waiting.length > this._most)
            this._waiting.shift();
        this._stopTimeout();
        this._timeoutId = GLib.timeout_add_seconds(GLib.PRIORITY_LOW, this._seconds, () => {
            this._timeoutId = 0;
            this._waiting = [];
            return GLib.SOURCE_REMOVE;
        });
    }

    clear() {
        this._stopTimeout();
        this._waiting = [];
    }

    _stopTimeout() {
        if (this._timeoutId)
            GLib.source_remove(this._timeoutId);
        this._timeoutId = 0;
    }
}
