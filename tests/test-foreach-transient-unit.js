// Unit test of lib/foreachTransient.js. The fake window has gjs' fault: one
// place per C function for the callback in use (GNOME/gjs#756).
import {unnestForeachTransient} from '../lib/foreachTransient.js';

/** Fresh fake of Meta.Window; `count` tells how the callbacks were released. */
function world() {
    const count = {twice: 0, held: 0};
    let slot = null;
    class Window {
        constructor(name, ...transients) {
            this.name = name;
            this.transients = transients;
        }

        foreach_transient(func) {
            slot = {refs: 1};
            count.held++;
            for (const window of [...this.transients]) {
                let more = false;
                try {
                    more = func(window);
                } catch {}
                if (!more)
                    break;
            }
            if (slot.refs === 0) {
                count.twice++;
            } else {
                slot.refs--;
                count.held--;
            }
        }
    }
    return {Window, count, stock: Window.prototype.foreach_transient};
}

/** What the Shell's window previews do. */
function attached(window) {
    const found = [];
    const iter = dialog => {
        found.push(dialog.name);
        dialog.foreach_transient(iter);
        return true;
    };
    window.foreach_transient(iter);
    return found.join();
}

export function run({assertEqual}) {
    return [
        ['unit: a dialog on a dialog is walked with every callback released once', () => {
            const {Window, count} = world();
            unnestForeachTransient(Window.prototype);
            const main = new Window('main', new Window('module', new Window('effect')), new Window('other'));
            assertEqual(attached(main), 'module,effect,other', 'windows in order');
            assertEqual(count.twice, 0, 'callbacks released twice');
            assertEqual(count.held, 0, 'callbacks never released');
        }],
        ['unit: the first false ends the walk', () => {
            const {Window} = world();
            unnestForeachTransient(Window.prototype);
            const seen = [];
            new Window('main', new Window('a'), new Window('b'), new Window('c'))
                .foreach_transient(window => seen.push(window.name) < 2);
            assertEqual(seen.join(), 'a,b');
        }],
        ['unit: a callback that throws ends its walk and not the caller', () => {
            const {Window} = world();
            unnestForeachTransient(Window.prototype);
            const logged = [];
            const logError = globalThis.logError;
            globalThis.logError = e => logged.push(e.message);
            let calls = 0;
            try {
                new Window('main', new Window('a'), new Window('b')).foreach_transient(() => {
                    calls++;
                    throw new Error('no');
                });
            } finally {
                globalThis.logError = logError;
            }
            assertEqual(calls, 1);
            assertEqual(logged.join(), 'no');
        }],
        ['unit: the original comes back, but not over a later wrapper', () => {
            const {Window, stock} = world();
            const proto = Window.prototype;
            unnestForeachTransient(proto)();
            assertEqual(proto.foreach_transient === stock, true, 'original back');

            const restore = unnestForeachTransient(proto);
            const ours = proto.foreach_transient;
            const theirs = function (func) {
                return ours.call(this, func);
            };
            proto.foreach_transient = theirs;
            restore();
            assertEqual(proto.foreach_transient === theirs, true, 'their wrapper stays');
            assertEqual(attached(new Window('main', new Window('a'))), 'a', 'still walks');
        }],
    ];
}
