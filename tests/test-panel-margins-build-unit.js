// Unit: a panel with margins is at its place from its first frame on. _init()
// measures it while panelBox has no margins yet, enable() adds them: placed by
// the first measurement it is too wide and hangs over the monitor's edge until
// a low-priority idle corrects it. No Shell here: the real methods run against
// a fake panelBox whose padding follows its style, as St's does.
import GLib from 'gi://GLib';

const [, bytes] = GLib.file_get_contents(
    `${GLib.get_current_dir()}/modules/alienware-dash-to-panel@hsx2coder/panel.js`);
const text = new TextDecoder().decode(bytes);

function method(name) {
    const at = text.search(new RegExp(`^ +${name}\\(.*\\) \\{$`, 'm'));
    const indent = text.slice(at).match(/^ +/)[0];
    return text.slice(at, text.indexOf(`\n${indent}}\n`, at) + indent.length + 2);
}

// enable() up to where the panel has been placed
function enableUntilPlaced() {
    const body = method('enable');
    const end = body.indexOf('if (!this.isStandalone) {');
    if (end < 0 || !body.slice(0, end).includes('this._setPanelPosition()'))
        throw new Error('enable() no longer places the panel before its isStandalone part');
    return `${body.slice(0, end)}}`;
}

class PanelBox {
    #style = null;
    #classes = new Set();

    has_style_class_name(name) { return this.#classes.has(name); }
    add_style_class_name(name) { this.#classes.add(name); }
    get_style() { return this.#style; }
    set_style(style) { this.#style = style; }
    get_theme_node() {
        // St.Side is TOP, RIGHT, BOTTOM, LEFT: the order of the CSS shorthand
        const px = [...(this.#style ?? '').matchAll(/(\d+)px/g)].map(m => Number(m[1]));
        return {get_padding: side => px[side] ?? 0};
    }
}

function build({position, margins, keepTopPanel = false}) {
    const St = {Side: {TOP: 0, RIGHT: 1, BOTTOM: 2, LEFT: 3}};
    const monitor = {index: 0, x: 0, y: 0, width: 1440, height: 900};
    const [ends, sides] = margins;
    const Main = {layoutManager: {primaryMonitor: monitor}};
    const SETTINGS = {
        get_int: key => ({'panel-top-bottom-margins': ends, 'panel-side-margins': sides})[key] ?? 0,
        get_boolean: key => key === 'group-apps' || (key === 'stockgs-keep-top-panel' && keepTopPanel),
    };
    const PanelSettings = {getPanelLength: () => 100, getPanelAnchor: () => 'MIDDLE', getPanelSize: () => 48};
    const Utils = {getScaleFactor: () => 1, getSystemMenuInfo: () => ({name: 'quickSettings'})};
    const Panel = new Function(
        'St', 'Main', 'SETTINGS', 'PanelSettings', 'Utils', 'Pos', 'AppIcons', 'MIN_PANEL_SIZE', 'GS_PANEL_SIZE',
        `return class {
            ${['getGeometry', '_setPanelBoxStyle', '_getRelevantPanelBoxStyles'].map(method).join('\n')}
            ${enableUntilPlaced()}
            getPosition() { return ${St.Side[position]}; }
            _maybeSetDockCss() {}
            _setPanelPosition() { this.placed = this.geom; }
        };`,
    )(St, Main, SETTINGS, PanelSettings, Utils, {anchorToPosition: {}}, {DEFAULT_PADDING_SIZE: 4}, 22, 28);
    const panel = new Panel();
    Object.assign(panel, {monitor, panelBox: new PanelBox(), statusArea: {}});
    panel.geom = panel.getGeometry(); // _init()
    panel.enable();
    return panel.placed;
}

export function run({assertEqual}) {
    const at = g => [g.x, g.y, g.w, g.h].join();
    return [
        ['unit: margins are part of the place a new panel is given', () => {
            assertEqual(at(build({position: 'BOTTOM', margins: [8, 20]})), '0,836,1400,48');
            assertEqual(at(build({position: 'TOP', margins: [8, 20]})), '0,0,1400,48');
            assertEqual(at(build({position: 'RIGHT', margins: [8, 20]})), '1352,0,48,884');
        }],
        ['unit: below the kept top bar a new panel has its whole thickness', () => {
            assertEqual(build({position: 'TOP', margins: [0, 0], keepTopPanel: true}).outerSize, 48);
        }],
        ['unit: without margins the place is the one measured first', () => {
            assertEqual(at(build({position: 'BOTTOM', margins: [0, 0]})), '0,852,1440,48');
        }],
    ];
}
