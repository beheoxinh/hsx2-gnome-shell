/*
 * Libraries the suite uses that a GNOME install may not have. A static
 * `import X from 'gi://X'` of a missing one fails the whole import graph, so
 * no module of the suite loads; these are loaded with import() in a try
 * instead. Shared by the Shell and the preferences, so it imports neither.
 *
 * At the top level of a file the Shell loads, await only gi:// libraries:
 * awaiting a file of the suite there made login ~0.9 s slower on the testbed.
 */

import GLib from 'gi://GLib';

export const OPTIONAL_LIBRARIES = [
    {
        namespace: 'GTop',
        name: 'libgtop',
        severity: 'warning',
        lost: 'System Monitor in the top bar',
        commands: {
            fedora: 'sudo dnf install libgtop2',
            debian: 'sudo apt install gir1.2-gtop-2.0',
            arch: 'sudo pacman -S libgtop',
            suse: 'sudo zypper install typelib-1_0-GTop-2_0',
            unknown: 'Install libgtop with GObject Introspection typelib (GTop-2.0)',
        },
    },
    {
        namespace: 'NM',
        name: 'libnm',
        severity: 'info',
        lost: 'live NetworkManager interface hot-plug in System Monitor (/proc fallback stays active)',
        commands: {
            fedora: 'sudo dnf install NetworkManager-libnm',
            debian: 'sudo apt install gir1.2-nm-1.0',
            arch: 'sudo pacman -S libnm',
            suse: 'sudo zypper install typelib-1_0-NM-1_0',
            unknown: 'Install NetworkManager GObject Introspection typelib (NM-1.0)',
        },
    },
    {
        namespace: 'Secret',
        name: 'libsecret',
        severity: 'info',
        lost: 'saved proxy passwords',
        commands: {
            fedora: 'sudo dnf install libsecret',
            debian: 'sudo apt install gir1.2-secret-1',
            arch: 'sudo pacman -S libsecret',
            suse: 'sudo zypper install typelib-1_0-Secret-1',
            unknown: 'Install libsecret with GObject Introspection typelib (Secret-1)',
        },
    },
];

/** Standalone GNOME extensions that duplicate built-in modules of this suite. */
export const CONFLICTING_EXTENSIONS = Object.freeze([
    {uuid: 'dash-to-dock@micxgx.gmail.com', name: 'Dash to Dock', conflictsWith: 'Bottom Panel Manager (Dash to Panel)'},
    {uuid: 'dash-to-panel@jderose9.github.com', name: 'Dash to Panel (standalone)', conflictsWith: 'Bottom Panel Manager'},
    {uuid: 'ubuntu-dock@ubuntu.com', name: 'Ubuntu Dock', conflictsWith: 'Bottom Panel Manager'},
    {uuid: 'ding@rastersoft.com', name: 'Desktop Icons NG (DING)', conflictsWith: 'Desktop, Context Menu'},
    {uuid: 'gtk4-ding@smedius.gitlab.com', name: 'GTK4 Desktop Icons NG', conflictsWith: 'Desktop, Context Menu'},
    {uuid: 'ubuntu-appindicators@ubuntu.com', name: 'Ubuntu AppIndicators', conflictsWith: 'Top Bar Manager (AppIndicator)'},
    {uuid: 'appindicatorsupport@rgcjonas.gmail.com', name: 'AppIndicator Support', conflictsWith: 'Top Bar Manager (AppIndicator)'},
    {uuid: 'user-theme@gnome-shell-extensions.gcampax.github.com', name: 'User Themes', conflictsWith: 'Appearance & Lock Screen (Shell Theme)'},
    {uuid: 'just-perfection-desktop@just-perfection', name: 'Just Perfection', conflictsWith: 'GNOME Customizer Manager'},
    {uuid: 'advanced-alt-tab@G-dH.github.com', name: 'AATWS (standalone)', conflictsWith: 'Window Application Manager'},
]);

const errors = new Map();

/** Identify package manager family from /etc/os-release contents. */
export function detectDistroFamily(osReleaseText = null) {
    let text = osReleaseText;
    if (text === null) {
        try {
            const [, bytes] = GLib.file_get_contents('/etc/os-release');
            text = new TextDecoder().decode(bytes);
        } catch {
            return 'unknown';
        }
    }
    const lower = String(text ?? '').toLowerCase();
    if (/^(id|id_like)=.*(fedora|nobara|rhel|centos|rocky|almalinux|bazzite)/m.test(lower))
        return 'fedora';
    if (/^(id|id_like)=.*(debian|ubuntu|pop|linuxmint|zorin|elementary|kali)/m.test(lower))
        return 'debian';
    if (/^(id|id_like)=.*(arch|manjaro|endeavouros|cachyos|garuda|steamos)/m.test(lower))
        return 'arch';
    if (/^(id|id_like)=.*(suse|opensuse|sles)/m.test(lower))
        return 'suse';
    return 'unknown';
}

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

/** Turn missing optional libraries into depBanner issues with distro install commands. */
export function libraryIssues(missing, distro = detectDistroFamily()) {
    return (missing ?? []).map(lib => ({
        id: `lib_${lib.namespace}`,
        severity: lib.severity ?? 'warning',
        title: `${lib.name} is not installed`,
        message: `Affected: ${lib.lost}.`,
        command: lib.commands?.[distro] ?? lib.commands?.unknown ?? '',
    }));
}

/**
 * Find conflicting standalone extensions that are currently enabled in org.gnome.shell.
 * Pure: pass enabled/disabled arrays (or read from GSettings in prefs).
 */
export function findConflictingExtensions(enabled = [], disabled = []) {
    const disabledSet = new Set(disabled ?? []);
    const activeSet = new Set((enabled ?? []).filter(uuid => !disabledSet.has(uuid)));
    return CONFLICTING_EXTENSIONS.filter(ext => activeSet.has(ext.uuid));
}
