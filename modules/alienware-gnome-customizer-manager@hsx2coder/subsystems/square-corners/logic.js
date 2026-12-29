/**
 * The block that squares GTK apps, built from the CSS already in use
 * (tests/test-square-corners.js). Plain functions, no shell.
 *
 * GTK has no !important. The user's gtk.css outranks themes and libadwaita
 * whatever the selectors, so `*` there is enough against those; the selectors
 * of the same file that round something are repeated after it, with 0. So are
 * the theme's: a copy of a theme often is that file.
 */

export const BEGIN = '/* >>> alienware-suite: square corners >>> */';
export const END = '/* <<< alienware-suite: square corners <<< */';

const RADIUS = /^border(-(top|bottom)-(left|right))?-radius$/;
const ZERO = /^(0(px|%|em)?\s*)+$/;
// dots, knobs and pictures of people are round shapes, not corners
const ROUND = /\bradio\b|\bavatar\b|\bscale\b.*\bslider\b/;
const COMMA = /,(?![^(]*\))/; // not the commas inside :not(a, b)

/** Every `selector { declarations }` of a stylesheet, @media ones included. */
export function cssRules(css) {
    const rules = [];
    const stack = [];
    let text = '';
    const tokens = /\/\*[\s\S]*?\*\/|"(\\.|[^"\\])*"|'(\\.|[^'\\])*'|[{};]|[^{};"'/]+|\//g;
    for (const [token] of css.matchAll(tokens)) {
        if (token.startsWith('/*'))
            continue;
        if (token === '{') {
            stack.push(text.trim());
            text = '';
        } else if (token === '}') {
            const selector = stack.pop();
            const inKeyframes = stack.some(s => s.startsWith('@keyframes'));
            if (selector && !selector.startsWith('@') && !inKeyframes)
                rules.push({selector, body: text});
            text = '';
        } else if (token === ';' && !stack.length) {
            text = ''; // @import, @define-color
        } else {
            text += token;
        }
    }
    return rules;
}

// the selectors of `css` that give some corner a radius
function roundedSelectors(css) {
    const out = [];
    for (const {selector, body} of cssRules(css)) {
        const rounds = body.split(';').some(part => {
            const colon = part.indexOf(':');
            return colon >= 0 && RADIUS.test(part.slice(0, colon).trim()) &&
                !ZERO.test(part.slice(colon + 1).trim());
        });
        if (!rounds)
            continue;
        const parts = selector.replace(/\s+/g, ' ').split(COMMA)
            .map(part => part.trim()).filter(part => !ROUND.test(part));
        if (parts.length)
            out.push(parts.join(', '));
    }
    return out;
}

/** `userCss` is the user's gtk.css without a block, `themeCss` the GTK theme's. */
export function squareBlock(userCss, themeCss = '') {
    const selectors = new Set([...roundedSelectors(themeCss), ...roundedSelectors(userCss)]);
    return [
        BEGIN,
        '* { border-radius: 0; }',
        ...[...selectors].map(selector => `${selector} { border-radius: 0; }`),
        'radio, avatar, scale slider, scale > trough > slider { border-radius: 9999px; }',
        END,
    ].join('\n');
}

/** `css` without any block of ours. */
export function stripBlock(css) {
    let out = css;
    for (let start = out.indexOf(BEGIN); start >= 0; start = out.indexOf(BEGIN)) {
        const end = out.indexOf(END, start);
        if (end < 0)
            break;
        out = out.slice(0, start) + out.slice(end + END.length).replace(/^\n/, '');
    }
    return out;
}

/** `css` with our block at its end, replacing an older one. */
export function addBlock(css, themeCss) {
    const own = stripBlock(css);
    const gap = own && !own.endsWith('\n') ? '\n' : '';
    return `${own}${gap}${squareBlock(own, themeCss)}\n`;
}
