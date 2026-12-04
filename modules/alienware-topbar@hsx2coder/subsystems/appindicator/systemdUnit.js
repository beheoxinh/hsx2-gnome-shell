// The systemd unit a process runs in, read from /proc. No imports, so the
// headless tests load it directly.
//
// GNOME, KDE and Flatpak start an app in a unit named after its desktop file
// (systemd's desktop environment integration convention):
//   app[-<launcher>]-<desktop id>-<random>.scope
//   app[-<launcher>]-<desktop id>@<random>.service
// with "-" inside the id escaped as "\x2d".

const APP_UNIT = /^app-(.+?)(?:-[^-]+\.scope|@[^@]*\.service|\.service)$/;

/**
 * @param {string} cgroup contents of /proc/<pid>/cgroup
 * @returns {string} the process's cgroup v2 path, '' when unknown
 */
export function cgroupPath(cgroup) {
    if (typeof cgroup !== 'string')
        return '';
    const line = cgroup.split('\n').find(l => l.startsWith('0::'));
    return line ? line.slice(3).trim() : '';
}

/**
 * The cgroup of the app unit holding a process: the innermost one, as an
 * app may nest cgroups of its own below it.
 *
 * @param {string} path a cgroup path, see cgroupPath()
 * @returns {string} that path cut after the app unit, '' when none
 */
export function appUnitPath(path) {
    const parts = (path ?? '').split('/');
    for (let i = parts.length - 1; i > 0; i--) {
        if (APP_UNIT.test(parts[i]))
            return parts.slice(0, i + 1).join('/');
    }
    return '';
}

/**
 * Desktop ids an app unit may be named after. The launcher part is optional,
 * so "app-message-5563.scope" may be launcher "message" or id "message":
 * both readings are returned, the whole name first.
 *
 * @param {string} unitPath see appUnitPath()
 * @returns {string[]} desktop ids to try, without ".desktop"
 */
export function appIdsFromUnit(unitPath) {
    const match = (unitPath ?? '').split('/').pop().match(APP_UNIT);
    if (!match)
        return [];
    const parts = match[1].split('-');
    const unescape = s => s.replace(/\\x([0-9a-fA-F]{2})/g,
        (_m, hex) => String.fromCharCode(parseInt(hex, 16)));
    return [...new Set([parts.join('-'), parts.slice(1).join('-')])]
        .filter(Boolean).map(unescape);
}

/**
 * @param {string} stat contents of /proc/<pid>/stat
 * @returns {number} the parent's pid, 0 when unknown
 */
export function parentPidFromStat(stat) {
    // the command name in parentheses may itself hold spaces and ")"
    const rest = typeof stat === 'string' ? stat.slice(stat.lastIndexOf(')') + 2) : '';
    return parseInt(rest.split(' ')[1], 10) || 0;
}
