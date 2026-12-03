// Pure-function tests: tray "custom-icons" rule matching (headless-safe).
import {
    customIconPatternMatches,
    findCustomIconRule,
} from '../modules/alienware-topbar@hsx2coder/subsystems/appindicator/customIconMatch.js';

const fail = msg => {
    throw new Error(msg);
};

export default [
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
];
