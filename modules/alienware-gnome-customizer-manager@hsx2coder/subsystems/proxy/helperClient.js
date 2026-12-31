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
    6: 'sing-box is missing or too old',
};

// pkexec runs bash by path; /usr/bin/bash is missing on non-usrmerged systems
const BASH = GLib.find_program_in_path('bash') ?? '/bin/bash';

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
    const cancelId = cancellable?.connect(() => {
        if (!proc.get_if_exited())
            proc.force_exit();
    });
    let stdout, stderr;
    try {
        [stdout, stderr] = await proc.communicate_utf8_async(input ?? '', cancellable);
    } catch (e) {
        if (cancellable?.is_cancelled() ||
            e?.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
            throw new HelperError('Operation cancelled', {cancelled: true});
        throw e;
    } finally {
        if (cancelId)
            cancellable.disconnect(cancelId);
    }
    if (cancellable?.is_cancelled())
        throw new HelperError('Operation cancelled', {cancelled: true});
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
    return run(['pkexec', BASH,
        GLib.build_filenamev([SYSTEM_DIR, 'install.sh']), SYSTEM_DIR]);
}

export function runUninstaller() {
    return run(['pkexec', BASH, GLib.build_filenamev([SYSTEM_DIR, 'uninstall.sh'])]);
}

/**
 * Whether the helper may run right now without a password dialog (the
 * rules file install.sh added for the installing user). Background re-applies
 * use it so a network change never pops up an authentication prompt.
 */
export async function canRunWithoutPrompt() {
    const pkcheck = GLib.find_program_in_path('pkcheck');
    if (!pkcheck)
        return false;
    try {
        const pid = new Gio.Credentials().get_unix_pid();
        await run([pkcheck, '--action-id', 'org.hsx2coder.alienware.proxy.manage',
            '--process', String(pid)]);
        return true;
    } catch (_) {
        return false;
    }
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
    const curl = GLib.find_program_in_path('curl');
    if (!curl)
        throw new HelperError('curl is not installed', {status: CURL_MISSING});
    try {
        const out = await run([curl, '-K', '-'], `${lines.join('\n')}\n`, cancellable);
        const [ip, secs] = out.trim().split('\n');
        return {ip: ip.trim(), ms: Math.round(Number(secs) * 1000)};
    } catch (e) {
        if (e.cancelled)
            throw e;
        // curl: "curl: (7) Failed to connect ..." is the useful part
        const msg = e.detail?.replace(/^curl: \(\d+\)\s*/, '') || e.message;
        throw new HelperError(msg, {status: e.status, detail: e.detail});
    }
}

const CURL_MISSING = -127;

/**
 * curl exit codes that mean the proxy itself is unusable: cannot resolve or
 * reach it (5, 7, 28), TLS to an HTTPS proxy (35, 60), SOCKS handshake or
 * login (97). Anything else (the test site down or blocked by the proxy)
 * says nothing about the server, so connecting goes ahead.
 */
const PROXY_DEAD = new Set([5, 7, 28, 35, 60, 97]);

/**
 * Check the server before routing the whole machine through it: a dead
 * server or a wrong password would otherwise cut the network until the
 * proxy is turned off again.
 *
 * @returns {Promise<string|null>} why the server cannot be used, or null
 */
export async function checkServer(profile, password, cancellable = null) {
    try {
        await testProfile(profile, password, cancellable);
        return null;
    } catch (e) {
        if (e.cancelled)
            throw e;
        if (e.status === CURL_MISSING)
            return null;  // cannot test: do not block
        // an HTTP proxy refusing the login answers CONNECT with 407 (exit 56)
        if (PROXY_DEAD.has(e.status) || (e.status === 56 && /\b407\b/.test(e.message)))
            return e.message;
        return null;
    }
}
