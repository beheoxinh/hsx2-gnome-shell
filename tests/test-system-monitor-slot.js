import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

import { growSlotSize } from '../modules/alienware-topbar@hsx2coder/subsystems/system-monitor/common.js';

function readText(relPath) {
    const file = Gio.File.new_for_path(`${GLib.get_current_dir()}/${relPath}`);
    const [, bytes] = file.load_contents(null);
    return new TextDecoder().decode(bytes);
}

const SRC = 'modules/alienware-topbar@hsx2coder/subsystems/system-monitor/extension.js';

export function run({ assert, assertEqual }) {
    return [
        [
            'auto width grows to the widest text, unrounded, and never shrinks',
            () => {
                let s = growSlotSize({ neededWidth: 18.2, neededHeight: 17, width: 0, height: 0 });
                assertEqual(s.width, 18.2, 'the natural width as it is, so the box does not move');
                assertEqual(s.height, 17);
                s = growSlotSize({ neededWidth: 12, neededHeight: 17, ...s });
                assertEqual(s.width, 18.2, 'a narrower text keeps the slot');
                s = growSlotSize({ neededWidth: 25, neededHeight: 17, ...s });
                assertEqual(s.width, 25, 'a wider text grows the slot');
            },
        ],
        [
            'a fixed width from the settings wins over the text, in both directions',
            () => {
                assertEqual(growSlotSize({ fixedWidth: 28, neededWidth: 40, neededHeight: 15 }).width, 28);
                assertEqual(growSlotSize({ fixedWidth: 28, neededWidth: 10, neededHeight: 15, width: 40 }).width, 28);
            },
        ],
        [
            'height only grows',
            () => {
                assertEqual(growSlotSize({ neededWidth: 10, neededHeight: 14.5, width: 10, height: 17 }).height, 17);
                assertEqual(growSlotSize({ neededWidth: 10, neededHeight: 18.5, width: 10, height: 17 }).height, 18.5);
            },
        ],
        [
            'a missing or broken measurement keeps the current size',
            () => {
                const s = growSlotSize({ neededWidth: NaN, neededHeight: -3, width: 21, height: 17 });
                assertEqual(s.width, 21);
                assertEqual(s.height, 17);
                const z = growSlotSize({});
                assertEqual(z.width, 0);
                assertEqual(z.height, 0);
            },
        ],
        [
            'panel readout labels sit in no-layout slots that follow their visibility and font',
            () => {
                const src = readText(SRC);
                const ctorStart = src.indexOf('this.text_items = this.create_text_items();');
                const ctorBody = src.slice(ctorStart, src.indexOf('this.actor.add_child(this.chart.actor);', ctorStart));
                assert(ctorBody.includes('slotReadout('), 'ElementBase adds text items through slotReadout');
                const fnStart = src.indexOf('function slotReadout(');
                assert(fnStart > 0, 'slotReadout exists');
                const fnBody = src.slice(fnStart, src.indexOf('\n}\n', fnStart));
                assert(fnBody.includes('set_no_layout(true)'), 'slot sets the no-layout flag');
                assert(fnBody.includes("bind_property('visible', slot, 'visible'"), 'slot hides with its label');
                assert(fnBody.includes("connect_after('style-changed'"), 'slot re-measures after the label restyles');
                assert(fnBody.includes("connect('notify::text'"), 'slot grows when a wider text arrives');
                assert(fnBody.includes('slot.queue_relayout()'), 'a size change relayouts the panel');
            },
        ],
        [
            'net digit widths go through the slot, not straight to set_width',
            () => {
                const src = readText(SRC);
                const start = src.indexOf('_applyDigitWidths() {');
                const body = src.slice(start, src.indexOf('create_menu_items()', start));
                assert(body.includes('setFixedWidth('), '_applyDigitWidths uses setFixedWidth');
                assert(!body.includes('.set_width('), 'no direct set_width left in _applyDigitWidths');
            },
        ],
    ];
}
