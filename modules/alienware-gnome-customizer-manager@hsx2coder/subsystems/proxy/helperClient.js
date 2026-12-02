/**
 * Runs the root helper (and the installer) through pkexec. The payload, which
 * may hold a proxy password, goes over stdin, never on the command line where
 * every user could read it from /proc.
 */

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

import {HELPER, SYSTEM_DIR} from './common.js';

Gio._promisify(Gio.Subprocess.prototype, 'communicate_utf8_async', 'communicate_utf8_finish');

// pkexec's own exit codes
const PKEXEC_DISMISSED = 126;
const PKEXEC_NOT_AUTHORIZED = 127;

const HELPER_ERRORS = {
    2: 'Invalid proxy settings',
    3: 'sing-box rejected the configuration',
    4: 'The proxy service could not be started',
    5: 'Cannot resolve the proxy server',
};

export class HelperError extends Error {
    constructor(message, {status = -1, detail = '', cancelled = false} = {}) {
        super(message);
        this.name = 'HelperError';
        this.status = status;
        this.detail = detail;
        /** the user closed the password dialog: not worth a notification */
        this.cancelled = cancelled;
    }
}

/**
 * @param {string[]} argv
 * @param {string|null} input written to stdin
 * @returns {Promise<string>} stdout
 */
async function run(argv, input = null, cancellable = null) {
    const proc = Gio.Subprocess.new(argv,
        Gio.SubprocessFlags.STDIN_PIPE | Gio.SubprocessFlags.STDOUT_PIPE |
        Gio.SubprocessFlags.STDERR_PIPE);
    const [stdout, stderr] = await proc.communicate_utf8_async(input ?? '', cancellable);
    const status = proc.get_if_exited() ? proc.get_exit_status() : -1;
    if (status === 0)
        return stdout ?? '';

    const detail = (stderr ?? '').trim();
    if (status === PKEXEC_DISMISSED)
        throw new HelperError('Authentication was cancelled', {status, cancelled: true});
    if (status === PKEXEC_NOT_AUTHORIZED)
        throw new HelperError('Not authorized to change the system proxy', {status, detail});
    throw new HelperError(HELPER_ERRORS[status] ?? `Failed (exit ${status})`, {status, detail});
}

/**
 * @param {'apply'|'start'|'stop'} command
 * @param {object|null} payload see common.js buildPayload()
 */
export function runHelper(command, payload = null, cancellable = null) {
    return run(['pkexec', HELPER, command], payload ? JSON.stringify(payload) : null, cancellable);
}

/** Install or update the service, helper and polkit files (asks for a password). */
export function runInstaller() {
    return run(['pkexec', '/usr/bin/bash',
        GLib.build_filenamev([SYSTEM_DIR, 'install.sh']), SYSTEM_DIR]);
}

export function runUninstaller() {
    return run(['pkexec', '/usr/bin/bash', GLib.build_filenamev([SYSTEM_DIR, 'uninstall.sh'])]);
}

/**
 * Fetch a URL through the proxy itself, without root and without touching
 * the running service: proves the server, port and credentials work.
 *
 * @param {import('./common.js').Profile} profile
 * @param {string} password
 * @returns {Promise<{ms: number, ip: string}>}
 */
export async function testProfile(profile, password, cancellable = null) {
    const scheme = {http: 'http', https: 'https', socks5: 'socks5h'}[profile.type];
    const host = profile.host.includes(':') ? `[${profile.host}]` : profile.host;
    // curl reads the options from stdin (-K -): the password never shows up
    // in argv; values are quoted with \" and \\ escaped per curl's config format
    const q = s => `"${String(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
    const lines = [
        `proxy = ${q(`${scheme}://${host}:${profile.port}`)}`,
        'url = "https://api.ipify.org"',
        'max-time = 10',
        'silent',
        'show-error',
        'write-out = "\\n%{time_total}"',
    ];
    if (profile.username)
        lines.push(`proxy-user = ${q(`${profile.username}:${password}`)}`);
    if (profile.type === 'https' && profile.insecure)
        lines.push('proxy-insecure');
    try {
        const out = await run(['curl', '-K', '-'], `${lines.join('\n')}\n`, cancellable);
        const [ip, secs] = out.trim().split('\n');
        return {ip: ip.trim(), ms: Math.round(Number(secs) * 1000)};
    } catch (e) {
        // curl: "curl: (7) Failed to connect ..." is the useful part
        const msg = e.detail?.replace(/^curl: \(\d+\)\s*/, '') || e.message;
        throw new HelperError(msg, {status: e.status, detail: e.detail});
    }
}
