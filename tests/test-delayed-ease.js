import GLib from 'gi://GLib';

// lib/delayedEase.js: GNOME Shell frees an ease()'s handlers only when its
// transition says 'stopped', which a delayed one that never started does not.

const {easeDelayed, releaseDelayed} =
    await import(`file://${GLib.get_current_dir()}/lib/delayedEase.js`);

const transition = (delay, playing = false) => ({
    delay,
    playing,
    said: [],
    is_playing() {
        return this.playing;
    },
    emit(...args) {
        this.said.push(args.join(' '));
    },
});

// what easeDelayed() uses of a Clutter.Actor: each ease() makes a transition
// for every property, as a mapped actor does
const actor = () => ({
    transitions: new Map(),
    handlers: [],
    ease(params) {
        for (const key of Object.keys(params)) {
            if (!['delay', 'duration', 'mode'].includes(key))
                this.transitions.set(key.replaceAll('_', '-'), transition(params.delay ?? 0));
        }
    },
    get_transition(name) {
        return this.transitions.get(name) ?? null;
    },
    connect(signal, handler) {
        this.handlers.push([signal, handler]);
    },
});

function equal(actual, expected, what) {
    const [a, b] = [JSON.stringify(actual), JSON.stringify(expected)];
    if (a !== b)
        throw new Error(`${what}: ${a} !== ${b}`);
}

export default [
    ['delayedEase: says stopped for a delayed ease that never started', () => {
        const a = actor();
        easeDelayed(a, {scale_x: 1, delay: 100, duration: 200});
        releaseDelayed(a);
        equal(a.get_transition('scale-x').said, ['stopped false'], 'said');
        releaseDelayed(a);
        equal(a.get_transition('scale-x').said, ['stopped false'], 'said once');
    }],
    ['delayedEase: also after another animation took the property over', () => {
        const a = actor();
        easeDelayed(a, {scale_x: 1, delay: 100, duration: 200});
        const first = a.get_transition('scale-x');
        a.ease({scale_x: 0, duration: 50});
        releaseDelayed(a);
        equal(first.said, ['stopped false'], 'the overwritten one');
        equal(a.get_transition('scale-x').said, [], 'the new one');
    }],
    ['delayedEase: leaves a running one alone', () => {
        const a = actor();
        easeDelayed(a, {opacity: 0, delay: 100, duration: 200});
        a.get_transition('opacity').playing = true;
        releaseDelayed(a);
        equal(a.get_transition('opacity').said, [], 'said');
    }],
    ['delayedEase: nothing is kept for an ease without delay', () => {
        const a = actor();
        easeDelayed(a, {opacity: 0, delay: 0, duration: 200});
        easeDelayed(a, {opacity: 0, duration: 200});
        equal(a.handlers.length, 0, 'destroy handlers');
    }],
    ['delayedEase: a destroyed actor releases every delayed ease, one handler', () => {
        const a = actor();
        easeDelayed(a, {opacity: 255, delay: 60, duration: 100});
        easeDelayed(a, {translation_y: 0, scale_x: 1, delay: 60, duration: 200});
        equal(a.handlers.map(h => h[0]), ['destroy'], 'handlers');
        a.handlers[0][1](a);
        equal(a.get_transition('opacity').said, ['stopped false'], 'first ease');
        // GNOME Shell's handlers are on the first property of each ease
        equal(a.get_transition('translation-y').said, ['stopped false'], 'second ease');
    }],
];
