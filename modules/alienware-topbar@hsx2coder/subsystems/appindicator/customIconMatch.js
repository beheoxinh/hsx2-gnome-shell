// Matching of "custom-icons" rules to indicator IDs. No imports, so both the
// shell (appIndicator.js) and the preferences page use the same rule.

/**
 * True when `pattern` matches the indicator ID `id`: an exact ID, or a
 * pattern where "*" stands for any text ("Antigravity_status_icon_*").
 *
 * @param {string} pattern
 * @param {string} id
 */
export function customIconPatternMatches(pattern, id) {
    if (!pattern || typeof id !== 'string')
        return false;
    if (pattern === id)
        return true;
    if (!pattern.includes('*'))
        return false;
    const re = pattern.split('*')
        .map(part => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&'))
        .join('.*');
    return new RegExp(`^${re}$`).test(id);
}

/**
 * The rule applied to `id`: an exact match first, else the first pattern.
 *
 * @param {Array<[string, string, string]>} rules - (id, icon, attention icon)
 * @param {string} id
 */
export function findCustomIconRule(rules, id) {
    return rules.find(([pattern]) => pattern === id) ??
        rules.find(([pattern]) => customIconPatternMatches(pattern, id)) ?? null;
}
