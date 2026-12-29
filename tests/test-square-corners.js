// Square corners: what is written into gtk.css (headless-safe).
import {
    addBlock,
    BEGIN,
    cssRules,
    squareBlock,
    stripBlock,
} from '../modules/alienware-gnome-customizer-manager@hsx2coder/subsystems/square-corners/logic.js';

const same = (a, b, msg) => {
    if (JSON.stringify(a) !== JSON.stringify(b))
        throw new Error(`${msg}: ${JSON.stringify(a)} !== ${JSON.stringify(b)}`);
};
const rules = block => block.split('\n').slice(2, -2);

export default [
    ['rules are read through comments, strings, @media and past @keyframes', () => {
        const css = `@define-color a #fff; @import url("x.css");
            /* } */ a { b: url("}{"); }
            @media (x) { c,
            d { e: f; } }
            @keyframes k { from { g: h; } }`;
        same(cssRules(css).map(r => r.selector.replace(/\s+/g, ' ')), ['a', 'c, d'], 'selectors');
    }],
    ['every rounded selector is squared, once', () => {
        const css = `button { color: red; border-radius: 2px 2px 0 0; }
            button.pill { border-radius: 9999px; }
            headerbar button { border-radius: 0 0 0 0; }
            row { border-top-left-radius: 12px; }
            box { margin: 1px; }`;
        same(rules(squareBlock(css, 'button { border-radius: 4px; } entry.search { border-radius: 100px; }')), [
            'button { border-radius: 0; }',
            'entry.search { border-radius: 0; }',
            'button.pill { border-radius: 0; }',
            'row { border-radius: 0; }',
        ], 'squared');
    }],
    ['dots, knobs and avatars are left round', () => {
        const css = `radio, check { border-radius: 100%; }
            scale > trough > slider { border-radius: 100%; }
            scrollbar slider { border-radius: 8px; }
            avatar.big { border-radius: 9999px; }
            a:not(.b, .c) { border-radius: 3px; }`;
        const block = squareBlock(css);
        same(rules(block), [
            'check { border-radius: 0; }',
            'scrollbar slider { border-radius: 0; }',
            'a:not(.b, .c) { border-radius: 0; }',
        ], 'squared');
        same(block.includes('radio, avatar, scale slider'), true, 'kept');
    }],
    ['the block is added once and leaves the file as it was', () => {
        const own = 'window { border-radius: 8px; }\n';
        const once = addBlock(own);
        same(addBlock(once), once, 'twice is once');
        same(once.startsWith(own + BEGIN), true, 'after the own rules');
        same(stripBlock(once), own, 'taken out');
        same(stripBlock(addBlock('')), '', 'a file of ours only');
        same(stripBlock(`${once}a {}\n`), `${own}a {}\n`, 'rules added after the block stay');
    }],
];
