// Unit tests: a '<elt>-graph-width' change resizes that element's chart, with a
// fake GSettings and chart; no Shell, only the source text.
import GLib from 'gi://GLib';

const SOURCE = 'modules/alienware-topbar@hsx2coder/subsystems/system-monitor/extension.js';

function loadResize() {
    const text = new TextDecoder().decode(GLib.file_get_contents(SOURCE)[1]);
    const base = text.slice(text.indexOf('const ElementBase = class'), text.indexOf('const Battery = class'));
    const method = base.match(/\n {4}(resize\([^)]*\) \{[\s\S]*?\n {4}\})\n/)[1];
    return new Function(`return ({${method}}).resize;`)();
}

// The chart width the element asks for when the setting changes, called the way
// the 'changed::<elt>-graph-width' handler calls it: without arguments.
function resizedWidth(style) {
    const widths = [];
    loadResize().call({
        elt: 'cpu',
        chart: {resize: width => widths.push(width)},
        extension: {
            _Schema: {get_int(key) {
                if (key !== 'cpu-graph-width')
                    throw new Error(`GSettings key ${key} not found`);
                return 100;
            }},
            _Style: {get: () => style},
        },
    });
    return widths;
}

export function run({assertEqual: eq}) {
    return [
        ['unit: a graph-width change gives the chart the new width', () => {
            eq(resizedWidth('').join(), '100');
        }],
        ['unit: the compact display divides the new width by 1.5', () => {
            eq(resizedWidth('-compact').join(), '67');
        }],
    ];
}
