// Unit: withChromeUnmapped() hides the shell chrome around a teardown, but not
// the actors GNOME destroys by itself a moment later.
import GLib from 'gi://GLib';

const source = new TextDecoder().decode(GLib.file_get_contents('extension.js')[1]);
const fnSource = source.match(/^function withChromeUnmapped\(fn\) \{\n[\s\S]*?^\}$/m)?.[0];

class Actor {
    constructor(visible = true) {
        this.visible = visible;
        this.calls = [];
        this._handler = null;
    }

    _set(visible) {
        if (this.visible === visible)
            return;
        this.visible = visible;
        this._handler?.();
    }

    hide() { this.calls.push('hide'); this._set(false); }
    show() { this.calls.push('show'); this._set(true); }
    connect(_signal, handler) { this.calls.push('connect'); this._handler = handler; return 1; }
    disconnect() { this.calls.push('disconnect'); this._handler = null; }
}

class WindowGroup extends Actor {}
class Lightbox extends Actor {}
class WorkspaceSwitcherPopup extends Actor {}
class MonitorGroup extends Actor {}

function world() {
    const children = [];
    const add = actor => { children.push(actor); return actor; };
    const layoutManager = {
        screenShieldGroup: add(new Actor()),
        modalDialogGroup: add(new Actor()),
        keyboardBox: add(new Actor()),
        uiGroup: {get_children: () => [...children]},
    };
    const wm = {_resizePopup: null};
    const deps = {
        Main: {layoutManager, wm},
        Meta: {WindowGroup},
        Lightbox: {Lightbox},
        WorkspaceSwitcherPopup: {WorkspaceSwitcherPopup},
        WorkspaceAnimation: {MonitorGroup},
    };
    const withChromeUnmapped = new Function(...Object.keys(deps),
        `${fnSource}\nreturn withChromeUnmapped;`)(...Object.values(deps));
    return {children, add, layoutManager, wm, withChromeUnmapped};
}

export function run({assert, assertEqual: eq}) {
    return [
        ['unit: the popups GNOME destroys by itself are left alone', () => {
            assert(fnSource, 'withChromeUnmapped() found in extension.js');
            const w = world();
            const popup = w.add(new WorkspaceSwitcherPopup());
            const strip = w.add(new MonitorGroup());
            const size = w.wm._resizePopup = w.add(new Actor());
            const panel = w.add(new Actor());
            let during;
            w.withChromeUnmapped(() => {
                during = [popup, strip, size, panel].map(a => a.visible).join();
            });
            eq(during, 'true,true,true,false', 'popup, strip, size, panel during fn()');
            eq([...popup.calls, ...strip.calls, ...size.calls].join(), '', 'never touched');
            assert(panel.visible, 'panel shown again');
        }],
        ['unit: the rest of the chrome is hidden and shown again', () => {
            const w = world();
            const {screenShieldGroup, modalDialogGroup, keyboardBox} = w.layoutManager;
            const kept = [screenShieldGroup, modalDialogGroup, keyboardBox,
                w.add(new WindowGroup()), w.add(new Lightbox())];
            const off = w.add(new Actor(false));
            const panel = w.add(new Actor());
            const changed = w.add(new Actor());
            const gone = w.add(new Actor());
            w.withChromeUnmapped(() => {
                assert(!panel.visible, 'hidden during fn()');
                changed.show();
                changed.hide();
                w.children.splice(w.children.indexOf(gone), 1);
            });
            eq(kept.flatMap(a => a.calls).join(), '', 'kept actors untouched');
            assert(!off.visible && !off.calls.length, 'a hidden actor stays hidden');
            assert(panel.visible, 'shown again');
            assert(!changed.visible, 'what a module set during fn() is kept');
            eq(gone.calls.join(), 'hide,connect', 'a destroyed actor is not touched again');
        }],
    ];
}
