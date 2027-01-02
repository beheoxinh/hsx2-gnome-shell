// Headless unit: the real AlbumArt class against fake actors and tonearm.
import GLib from 'gi://GLib';

const path = 'modules/alienware-dash-to-panel@hsx2coder/media/utils/ui/AlbumArt.js';
const source = new TextDecoder().decode(GLib.file_get_contents(path)[1]);

function albumArt() {
    const arm = [];
    class Actor {
        constructor(...args) {
            this.handlers = new Map();
            this.transitions = new Set();
            this.rotation_angle_z = 0;
            this.mapped = false;
            this._init(...args);
        }

        _init(params) { Object.assign(this, params); }
        connect(signal, fn) { this.handlers.set(signal, [...this.handlers.get(signal) ?? [], fn]); }
        emit(signal) { this.handlers.get(signal)?.forEach(fn => fn(this)); }
        connectObject() {}
        disconnectObject() {}
        add_child() {}
        set_child() {}
        add_transition(name, transition) { this.transitions.add(name); this.transition = transition; }
        remove_transition(name) { this.transitions.delete(name); }
        destroy() { this.emit('destroy'); }
    }
    class Tonearm {
        moveToPlaying() { arm.push('playing'); }
        moveToParked() { arm.push('parked'); }
        destroy() { arm.push('destroy'); }
    }
    class PropertyTransition {
        constructor(props) { Object.assign(this, props); }
        set_from() {}
        set_to() {}
    }
    const mocks = {
        St: {BoxLayout: Actor, Widget: Actor, Bin: Actor, DrawingArea: Actor},
        Gio: {Cancellable: class { cancel() {} }},
        GObject: {registerClass: (meta, cls) => cls, TYPE_DOUBLE: 'double'},
        Clutter: {PropertyTransition, Interval: class { constructor(props) { Object.assign(this, props); } }, FixedLayout: class {}, AnimationMode: {LINEAR: 1}, ActorAlign: {CENTER: 2}},
        Graphene: {Point: class {}},
        Tonearm,
        ALBUM_ART_ROTATION_SPEED: 20,
        SPIN_TRANSITION: 'spin',
    };
    const body = source.slice(source.indexOf('/** @param {Gio.Settings} settings @returns'))
        .replace('export const AlbumArt', 'const AlbumArt');
    const AlbumArt = new Function(...Object.keys(mocks), `${body}\nreturn AlbumArt;`)(...Object.values(mocks));
    const art = new AlbumArt({get_int: () => 340, connect: () => 1, disconnect() {}});
    const map = mapped => {
        art.mapped = mapped;
        art.emit('notify::mapped');
    };
    return {art, arm, map, spinning: () => art._rotatingContainer.transitions.has('spin')};
}

export function run({assertEqual}) {
    return [
        ['unit: a playing track spins the disc and puts the arm on it; paused lifts both', () => {
            const {art, arm, map, spinning} = albumArt();
            map(true);
            art.startRotation(true);
            assertEqual(spinning(), true, 'no spin while playing');
            // an interval made from whole numbers is an int one: steps of a degree
            assertEqual(art._rotatingContainer.transition.interval?.value_type, 'double');
            assertEqual(arm.join(), 'playing');
            art.pauseRotation();
            assertEqual(spinning(), false);
            assertEqual(arm.join(), 'playing,parked');
            art.syncRotationToPosition(0.25);
            assertEqual(art._rotatingContainer.rotation_angle_z, 90, 'disc ignores a seek');
        }],
        ['unit: nothing spins while the popup is closed; it resumes when shown', () => {
            const {art, map, spinning} = albumArt();
            art.startRotation(true);
            assertEqual(spinning(), false, 'spin added on an unmapped actor');
            map(true);
            assertEqual(spinning(), true);
            map(false);
            assertEqual(spinning(), false);
            map(true);
            assertEqual(spinning(), true);
        }],
        ['unit: destroy while spinning only stops the spin and destroys the arm', () => {
            // destroy(), and a parent's cascade, which only emits the signal
            for (const end of [art => art.destroy(), art => art.emit('destroy')]) {
                const {art, arm, map, spinning} = albumArt();
                map(true);
                art.startRotation(true);
                arm.length = 0;
                end(art);
                // late calls from the controls must not reach the dead arm
                art.startRotation(true);
                art.pauseRotation();
                art.stopRotation();
                assertEqual(spinning(), false);
                assertEqual(arm.join(), 'destroy');
            }
        }],
    ];
}
