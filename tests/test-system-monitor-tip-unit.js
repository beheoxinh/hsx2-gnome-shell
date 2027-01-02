// Headless unit: the real TipBox class against a fake actor. No Shell imports.
import GLib from 'gi://GLib';

const path = 'modules/alienware-topbar@hsx2coder/subsystems/system-monitor/extension.js';
const source = new TextDecoder().decode(GLib.file_get_contents(path)[1]);

function tipBox() {
    // GJS logs a critical, without throwing, for a call on a disposed actor
    const calls = [];
    class Actor {
        constructor() {
            this.handlers = [];
            this.disposed = false;
        }

        connect(signal, fn) {
            if (signal === 'destroy')
                this.handlers.push(fn);
        }

        destroy() {
            calls.push(this.disposed ? 'destroy after dispose' : 'destroy');
            this.dispose();
        }

        // what a C-side cascade from a parent does
        dispose() {
            if (this.disposed)
                return;
            this.handlers.forEach(fn => fn(this));
            this.disposed = true;
        }
    }
    const body = source.slice(source.indexOf('const TipBox ='),
        source.indexOf('// This class swaps the vertical'));
    const TipBox = new Function('St', `${body}\nreturn TipBox;`)({BoxLayout: Actor});
    return {box: new TipBox({}), calls};
}

export function run({assertEqual}) {
    return [
        ['unit: destroy() leaves an actor the panel already disposed alone', () => {
            const {box, calls} = tipBox();
            box.actor.dispose();
            box.destroy();
            assertEqual(calls.join(), '');
        }],
        ['unit: destroy() takes a live actor with it unless the caller keeps it', () => {
            const owned = tipBox(), kept = tipBox();
            owned.box.destroy();
            kept.box.destroy(true);
            assertEqual(owned.calls.join(), 'destroy');
            assertEqual(kept.calls.join(), '');
        }],
    ];
}
