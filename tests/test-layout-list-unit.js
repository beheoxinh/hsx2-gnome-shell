// Unit: nothing may stay on Mutter's layout list after an actor is gone.
// Mutter lists a child of a no-layout parent (uiGroup) once per relayout
// request, skips a request only while none of its sizes was read since the last
// one, and drops a single entry when the actor leaves the stage. A second entry
// is laid out off the stage: "Spurious clutter_actor_allocate called for ...".
// No Shell here: LaidOut is that rule, run against the real methods.
import GLib from 'gi://GLib';

function source(file) {
    const [, bytes] = GLib.file_get_contents(`${GLib.get_current_dir()}/modules/${file}`);
    return new TextDecoder().decode(bytes);
}

function method(text, name) {
    const at = text.search(new RegExp(`^ +${name}\\(.*\\) \\{$`, 'm'));
    const indent = text.slice(at).match(/^ +/)[0];
    return text.slice(at, text.indexOf(`\n${indent}}\n`, at) + indent.length + 2);
}

class LaidOut {
    listed = 1; // mapped by being added
    #asked = true; // not a size read since the last request
    #size = null;

    constructor(natural) { this.natural = natural; }
    #ask() {
        if (!this.#asked)
            this.listed++;
        this.#asked = true;
    }
    // a size of its own is answered without the children, and is no "read"
    #read(i) {
        if (this.#size)
            return this.#size[i];
        this.#asked = false;
        return this.natural[i];
    }
    get natural_width_set() { return this.#size !== null; }
    get width() { return this.#read(0); }
    get height() { return this.#read(1); }
    get_preferred_width() { return [0, this.#read(0)]; }
    get_preferred_height() { return [0, this.#read(1)]; }
    set_position(x, y) { this.at = [x, y]; this.#ask(); }
    set_size(w, h) {
        if (this.#size?.[0] === w && this.#size[1] === h)
            return;
        this.#size = [w, h];
        this.#ask();
    }
    unmapChildren() { this.#ask(); }
    leaveStage() { this.listed--; }
}

export function run({assertEqual}) {
    const St = {Side: {TOP: 0, BOTTOM: 2}};
    const Main = {layoutManager: {_updateHotCorners() {}, _updatePanelBarrier() {}}};
    const place = new Function('St', 'Main', `return class {
        ${method(source('alienware-dash-to-panel@hsx2coder/panel.js'), '_setPanelPosition')}
    }.prototype._setPanelPosition;`)(St, Main);
    const panel = natural => ({
        geom: {x: 0, y: 1160, w: 1920, h: 40, position: St.Side.BOTTOM},
        clipContainer: new LaidOut(natural),
        panel: {add_style_class_name() {}, remove_style_class_name() {}},
        statusArea: {}, set_size() {}, _setVertical() {}, _setPanelClip() {},
    });
    return [
        ['unit: a panel torn down before its first frame leaves no layout entry', () => {
            // with its buttons in, and while they are still hidden
            for (const natural of [[1920, 40], [0, 0]]) {
                const p = panel(natural);
                place.call(p);
                p.clipContainer.unmapChildren(); // the chrome is hidden for the teardown
                p.clipContainer.leaveStage();
                assertEqual(p.clipContainer.listed, 0, `natural size ${natural}`);
                assertEqual(p.clipContainer.at.join(), '0,1160');
            }
        }],
        ['unit: a panel moved later keeps the size its clip was given', () => {
            const p = panel([1920, 40]);
            place.call(p);
            p.clipContainer.set_size(1900, 48); // _setPanelClip(): panelBox with its margins
            place.call(p);
            assertEqual([p.clipContainer.width, p.clipContainer.height].join(), '1900,48');
        }],
        ['unit: a tray name hidden before its first frame leaves no layout entry', () => {
            const text = source('alienware-topbar@hsx2coder/subsystems/appindicator/trayTooltip.js');
            const show = new Function('GAP', 'EDGE', `return class {
                ${method(text, '_place')}
            }.prototype._place;`)(6, 4);
            const label = new LaidOut([100, 24]);
            show.call({
                _label: label, _monitor: {x: 0, y: 0, width: 1000, height: 800},
                _button: {get_transformed_position: () => [50, 10], get_transformed_size: () => [20, 16]},
            });
            label.leaveStage();
            assertEqual(label.listed, 0);
        }],
    ];
}
