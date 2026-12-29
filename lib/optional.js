/*
 * Libraries the suite uses that a GNOME install may not have. A static
 * `import X from 'gi://X'` of a missing one fails the whole import graph, so
 * no module of the suite loads; these are loaded with import() in a try
 * instead. Shared by the Shell and the preferences, so it imports neither.
 *
 * At the top level of a file the Shell loads, await only gi:// libraries:
 * awaiting a file of the suite there made login ~0.9 s slower on the testbed.
 */

export const OPTIONAL_LIBRARIES = [
    {namespace: 'GTop', name: 'libgtop', lost: 'System Monitor in the top bar'},
    {namespace: 'NM', name: 'libnm', lost: 'System Monitor in the top bar'},
    {namespace: 'Secret', name: 'libsecret', lost: 'saved proxy passwords'},
];

const errors = new Map();

/** @returns {Promise<object|null>} the namespace, or null when it cannot load */
export async function optionalLibrary(namespace) {
    try {
        return (await import(`gi://${namespace}`)).default;
    } catch (error) {
        errors.set(namespace, error);
        return null;
    }
}

/** @returns {Error|null} why optionalLibrary() returned null */
export function libraryError(namespace) {
    return errors.get(namespace) ?? null;
}

/** @returns {Promise<object[]>} the entries that do not load */
export async function missingLibraries(libraries = OPTIONAL_LIBRARIES) {
    const loaded = await Promise.all(libraries.map(l => optionalLibrary(l.namespace)));
    return libraries.filter((_, i) => !loaded[i]);
}
