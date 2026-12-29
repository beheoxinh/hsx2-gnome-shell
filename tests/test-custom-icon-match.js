// Pure-function tests: tray "custom-icons" rule matching (headless-safe).
import {
    customIconPatternMatches,
    findCustomIconRule,
    isHiddenIndicator,
    replaceRule,
    ruleKeyFor,
} from '../modules/alienware-topbar@hsx2coder/subsystems/appindicator/customIconMatch.js';

const fail = msg => {
    throw new Error(msg);
};

export default [
    ['an edited rule keeps its place', () => {
        const out = replaceRule([['a', '1'], ['b', '2'], ['c', '3']], 'b', 'd', ['d', '4']);
        if (JSON.stringify(out) !== '[["a","1"],["d","4"],["c","3"]]')
            fail(JSON.stringify(out));
    }],
    ['taking the ID of another rule replaces that rule', () => {
        const out = replaceRule([['a', '1'], ['b', '2'], ['c', '3']], 'c', 'a', ['a', '4']);
        if (JSON.stringify(out) !== '[["b","2"],["a","4"]]')
            fail(JSON.stringify(out));
    }],
    ['without a new value both IDs are dropped', () => {
        const out = replaceRule([['a', '1'], ['b', '2'], ['c', '3']], 'a', 'c');
        if (JSON.stringify(out) !== '[["b","2"]]')
            fail(JSON.stringify(out));
    }],
    ['a new rule goes last', () => {
        const out = replaceRule([['a', '1']], null, 'b', ['b', '2']);
        if (JSON.stringify(out) !== '[["a","1"],["b","2"]]')
            fail(JSON.stringify(out));
    }],
    ['exact ID matches', () => {
        if (!customIconPatternMatches('smart-ai', 'smart-ai'))
            fail('exact');
    }],
    ['different ID without wildcard does not match', () => {
        if (customIconPatternMatches('smart', 'smart-ai'))
            fail('prefix matched');
    }],
    ['"*" matches a changing counter', () => {
        if (!customIconPatternMatches('Antigravity_status_icon_*', 'Antigravity_status_icon_12'))
            fail('glob');
        if (customIconPatternMatches('Antigravity_status_icon_*', 'Other_status_icon_1'))
            fail('glob too wide');
    }],
    ['regex characters in IDs are literal', () => {
        if (customIconPatternMatches('a.b*', 'axb1'))
            fail('dot was a regex wildcard');
        if (!customIconPatternMatches('tray-icon (main)*', 'tray-icon (main) 2'))
            fail('parentheses');
    }],
    ['empty pattern never matches', () => {
        if (customIconPatternMatches('', ''))
            fail('empty');
    }],
    ['exact rule wins over an earlier pattern', () => {
        const rules = [['app_*', 'pattern-icon', ''], ['app_1', 'exact-icon', '']];
        if (findCustomIconRule(rules, 'app_1')?.[1] !== 'exact-icon')
            fail('exact did not win');
        if (findCustomIconRule(rules, 'app_2')?.[1] !== 'pattern-icon')
            fail('pattern not used');
        if (findCustomIconRule(rules, 'other') !== null)
            fail('unrelated matched');
    }],
    ['a rule can name an app by Title when IDs are shared', () => {
        const id = 'tray-icon tray app main-tray';
        const rules = [['hsx2dock', 'dock-icon', ''], ['hsx2*', 'any-hsx2', '']];
        if (findCustomIconRule(rules, id, 'hsx2dock')?.[1] !== 'dock-icon')
            fail('exact title');
        if (findCustomIconRule(rules, id, 'hsx2bridgeweb-tauri')?.[1] !== 'any-hsx2')
            fail('title pattern');
        if (findCustomIconRule([[id, 'by-id', '']], id, 'hsx2dock')?.[1] !== 'by-id')
            fail('id first');
        if (findCustomIconRule(rules, id, '') !== null)
            fail('empty title matched');
    }],
    ['hidden-icons match by ID, Title or window class', () => {
        if (!isHiddenIndicator(['Antigravity_status_icon_*'], {id: 'Antigravity_status_icon_1', title: ''}))
            fail('id pattern');
        if (!isHiddenIndicator(['hsx2dock'], {id: 'tray-icon tray app main-tray', title: 'hsx2dock'}))
            fail('title');
        if (!isHiddenIndicator(['steam'], {wmClass: 'steam'}))
            fail('wm class');
        if (isHiddenIndicator(['hsx2dock'], {id: 'tray-icon tray app main-tray', title: 'hsx2bridgeweb-tauri'}))
            fail('other app hidden');
        if (isHiddenIndicator([], {id: 'x'}) || isHiddenIndicator([''], {id: ''}))
            fail('empty');
    }],
    ['ruleKeyFor uses the Title only when the ID is shared', () => {
        const a = {id: 'tray-icon tray app main-tray', title: 'hsx2dock'};
        const b = {id: 'tray-icon tray app main-tray', title: 'hsx2bridgeweb-tauri'};
        const c = {id: 'Antigravity_status_icon_1', title: ''};
        if (ruleKeyFor(a, [a, b, c]) !== 'hsx2dock')
            fail('shared id');
        if (ruleKeyFor(c, [a, b, c]) !== c.id)
            fail('unique id');
        if (ruleKeyFor({id: 'x', title: ''}, [{id: 'x', title: 'y'}]) !== 'x')
            fail('no title to use');
    }],
];
