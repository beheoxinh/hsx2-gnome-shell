// Matching of tray icon rules ("custom-icons" and "hidden-icons") to running
// indicators. No imports, so both the shell (appIndicator.js,
// indicatorStatusIcon.js) and the preferences page use the same rules.
//
// A rule names an indicator by its Indicator ID or, when several apps share
// one ID (every Tauri app registers "tray-icon tray app main-tray"), by its
// Title. Either may use "*" as a wildcard.

/**
 * True when `pattern` matches `value`: an exact value, or a pattern where "*"
 * stands for any text ("Antigravity_status_icon_*").
 *
 * @param {string} pattern
 * @param {string} value
 */
export function customIconPatternMatches(pattern, value) {
    if (!pattern || typeof value !== 'string' || !value)
        return false;
    if (pattern === value)
        return true;
    if (!pattern.includes('*'))
        return false;
    const re = pattern.split('*')
        .map(part => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&'))
        .join('.*');
    return new RegExp(`^${re}$`).test(value);
}

/**
 * The rule applied to an indicator, most specific first: an exact ID, an
 * exact Title, an ID pattern, then a Title pattern.
 *
 * @param {Array<[string, string, string]>} rules - (ID or Title, icon, attention icon)
 * @param {string} id
 * @param {string} [title]
 */
export function findCustomIconRule(rules, id, title = '') {
    const exact = value => value ? rules.find(([pattern]) => pattern === value) : undefined;
    const glob = value => rules.find(([pattern]) => customIconPatternMatches(pattern, value));
    return exact(id) ?? exact(title) ?? glob(id) ?? glob(title) ?? null;
}

/**
 * True when one of `patterns` ("hidden-icons") names this indicator by its
 * ID, Title or, for a legacy X11 tray icon, its window class.
 *
 * @param {string[]} patterns
 * @param {{id?: string, title?: string, wmClass?: string}} indicator
 */
export function isHiddenIndicator(patterns, {id = '', title = '', wmClass = ''} = {}) {
    return patterns.some(pattern =>
        customIconPatternMatches(pattern, id) ||
        customIconPatternMatches(pattern, title) ||
        customIconPatternMatches(pattern, wmClass));
}

/**
 * The value a new rule should store for `item`: its ID, unless another
 * running indicator shares that ID, then its Title (when it has one).
 *
 * @param {{id: string, title: string}} item
 * @param {Array<{id: string, title: string}>} running
 */
export function ruleKeyFor(item, running = []) {
    const shared = running.some(other => other !== item && other.id === item.id &&
        other.title !== item.title);
    return shared && item.title ? item.title : item.id;
}

/**
 * "custom-icons" or "custom-names" after an edit: the rules of `previousId` and
 * `id` go, `next` takes the place `previousId` had (the end when it had none).
 *
 * @param {Array<string[]>} rules - each starts with its ID or Title
 * @param {?string} previousId - ID of the edited rule, null for a new one
 * @param {string} id
 * @param {?string[]} [next] - null removes
 */
export function replaceRule(rules, previousId, id, next = null) {
    const at = rules.findIndex(rule => rule[0] === previousId);
    const keep = rule => rule[0] !== previousId && rule[0] !== id;
    const out = rules.filter(keep);
    if (next)
        out.splice(at < 0 ? out.length : rules.slice(0, at).filter(keep).length, 0, next);
    return out;
}
