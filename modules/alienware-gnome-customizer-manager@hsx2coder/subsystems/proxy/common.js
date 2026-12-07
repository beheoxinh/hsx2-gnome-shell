/**
 * Shared by the shell side (indicator.js) and the preferences (prefs.js) of
 * the system proxy: constants, profile parsing and the payload sent to the
 * root helper. GLib/Gio only, so it loads in both processes and in tests.
 *
 * The root half lives in ./system: alienware-proxy-helper writes the sing-box
 * configuration and drives alienware-proxy.service; install.sh puts it in
 * place. Nothing here talks to sing-box directly.
 */

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

export const UNIT_NAME = 'alienware-proxy.service';
export const UNIT_OBJECT_PATH = '/org/freedesktop/systemd1/unit/alienware_2dproxy_2eservice';
/** Where install.sh and the helper look for sing-box, in this order. */
export const SING_BOX_PATHS = ['/usr/bin/sing-box', '/usr/local/bin/sing-box'];
/** Oldest sing-box the generated configuration works with (helper too). */
export const MIN_SING_BOX = '1.12.0';
export const HELPER = '/usr/local/libexec/alienware-proxy-helper';
export const UNIT_FILE = '/etc/systemd/system/alienware-proxy.service';
export const POLICY_FILE = '/usr/share/polkit-1/actions/org.hsx2coder.alienware.proxy.policy';

/**
 * The proxy's own icon (a globe and an arrow out): network-vpn-symbolic
 * would look the same as a NetworkManager VPN. "-symbolic.svg" makes the
 * shell and GTK recolor it like theme icons.
 */
export function proxyIcon() {
    return Gio.FileIcon.new(Gio.File.new_for_path(GLib.build_filenamev([
        GLib.path_get_dirname(GLib.filename_from_uri(import.meta.url)[0]),
        'icons', 'alienware-proxy-symbolic.svg'])));
}

/** Directory holding the helper, unit and installer shipped with the suite. */
export const SYSTEM_DIR = GLib.build_filenamev([
    GLib.path_get_dirname(GLib.filename_from_uri(import.meta.url)[0]), 'system']);

export const PROFILE_TYPES = [
    {id: 'http', label: 'HTTP'},
    {id: 'https', label: 'HTTPS (TLS to the proxy)'},
    {id: 'socks5', label: 'SOCKS5'},
];
export const DEFAULT_PORTS = {http: 8080, https: 443, socks5: 1080};

export const DNS_PRESETS = [
    {id: 'cloudflare', label: 'Cloudflare (1.1.1.1)'},
    {id: 'google', label: 'Google (8.8.8.8)'},
    {id: 'quad9', label: 'Quad9 (9.9.9.9)'},
    {id: 'adguard', label: 'AdGuard DNS'},
    {id: 'custom', label: 'Custom DoH URL'},
];
export const UDP_MODES = [
    {id: 'auto', label: 'Automatic', hint: 'Through SOCKS5; blocked for HTTP proxies so browsers fall back from QUIC to TCP'},
    {id: 'block', label: 'Block', hint: 'Only TCP leaves the machine'},
    {id: 'direct', label: 'Direct', hint: 'Games and calls skip the proxy (they show your real IP)'},
];
export const LOG_LEVELS = ['error', 'warn', 'info', 'debug'];

/** Settings keys that change the generated configuration. */
export const CONFIG_KEYS = ['proxy-profiles', 'proxy-active-profile', 'proxy-dns',
    'proxy-dns-custom', 'proxy-udp', 'proxy-ipv6', 'proxy-bypass-lan', 'proxy-bypass',
    'proxy-log-level'];

const HOST_RE = /^(?=.{1,253}$)([A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.)*[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/;
const DOMAIN_RE = /^(?=.{1,253}$)([A-Za-z0-9_](?:[A-Za-z0-9_-]{0,61}[A-Za-z0-9])?\.)*[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/;
const IPV4_RE = /^(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/;

export function isIPv4(s) {
    return IPV4_RE.test(s);
}

export function isIPv6(s) {
    // GLib's parser is exact and cheap; a regex for IPv6 is neither
    return s.includes(':') && Gio.InetAddress.new_from_string(s)?.get_family() === Gio.SocketFamily.IPV6;
}

export function isValidHost(s) {
    if (typeof s !== 'string')
        return false;
    s = s.replace(/^\[(.*)\]$/, '$1');
    return isIPv4(s) || isIPv6(s) || HOST_RE.test(s);
}

/** @returns {boolean} the entry is a CIDR range or bare address */
function isCidr(s) {
    const [addr, bits, extra] = s.split('/');
    if (extra !== undefined)
        return false;
    const v4 = isIPv4(addr);
    if (!v4 && !isIPv6(addr))
        return false;
    if (bits === undefined)
        return true;
    if (!/^\d{1,3}$/.test(bits))
        return false;
    return Number(bits) <= (v4 ? 32 : 128);
}

/**
 * Normalize the "go direct" list the same way the helper does, and report
 * entries the helper would refuse so prefs can flag them before saving.
 *
 * @param {string[]} entries
 * @returns {{entries: string[], invalid: string[]}}
 */
export function parseBypass(entries) {
    const seen = new Set();
    const out = [];
    const invalid = [];
    for (const raw of entries) {
        let e = raw.trim().toLowerCase();
        if (!e || e.startsWith('#'))
            continue;
        if (e.startsWith('*.'))
            e = e.slice(2);
        e = e.replace(/^\.+/, '');
        if (!(isCidr(e) || DOMAIN_RE.test(e))) {
            invalid.push(raw.trim());
            continue;
        }
        if (!seen.has(e)) {
            seen.add(e);
            out.push(e);
        }
    }
    return {entries: out, invalid};
}

/**
 * @typedef {object} Profile
 * @property {string} id
 * @property {string} name
 * @property {'http'|'https'|'socks5'} type
 * @property {string} host
 * @property {number} port
 * @property {string} username
 * @property {boolean} insecure  skip TLS verification (https only)
 * @property {number} updated    bumped on every edit, including the password,
 *                               so the shell re-applies a running proxy
 */

/** @returns {string|null} why the profile cannot be used, or null */
export function validateProfile(p) {
    if (!p || typeof p !== 'object')
        return 'missing';
    if (!PROFILE_TYPES.some(t => t.id === p.type))
        return 'Choose a proxy type';
    if (!isValidHost(p.host))
        return 'Server is not a valid host name or IP address';
    if (!Number.isInteger(p.port) || p.port < 1 || p.port > 65535)
        return 'Port must be 1-65535';
    if (typeof p.username !== 'string' || p.username.length > 256 || /[\x00-\x1f\x7f]/.test(p.username))
        return 'Invalid user name';
    return null;
}

/** @returns {Profile[]} profiles from the JSON key; broken entries are dropped */
export function parseProfiles(json) {
    let list;
    try {
        list = JSON.parse(json);
    } catch (_) {
        return [];
    }
    if (!Array.isArray(list))
        return [];
    const out = [];
    const ids = new Set();
    for (const p of list) {
        if (!p || typeof p.id !== 'string' || !p.id || ids.has(p.id))
            continue;
        const profile = {
            id: p.id,
            name: typeof p.name === 'string' ? p.name : '',
            type: p.type,
            host: typeof p.host === 'string' ? p.host.trim() : '',
            port: Number(p.port),
            username: typeof p.username === 'string' ? p.username : '',
            insecure: p.insecure === true,
            updated: Number(p.updated) || 0,
        };
        if (validateProfile(profile) === null) {
            ids.add(p.id);
            out.push(profile);
        }
    }
    return out;
}

export function newProfileId() {
    return GLib.uuid_string_random();
}

/** "socks5://10.0.0.5:1080" for subtitles and menus */
export function describeProfile(p) {
    const host = isIPv6(p.host) ? `[${p.host}]` : p.host;
    return `${p.type}://${host}:${p.port}`;
}

export function profileLabel(p) {
    return p.name || describeProfile(p);
}

/** @returns {{profiles: Profile[], active: Profile|null}} */
export function activeProfile(settings) {
    const profiles = parseProfiles(settings.get_string('proxy-profiles'));
    const id = settings.get_string('proxy-active-profile');
    return {profiles, active: profiles.find(p => p.id === id) ?? profiles[0] ?? null};
}

/**
 * The JSON the root helper reads on stdin (see system/alienware-proxy-helper
 * parse()). Everything is validated again there.
 *
 * @param {Gio.Settings} settings gnome-customizer-manager settings
 * @param {Profile} profile
 * @param {string} password from the keyring, '' when none
 */
export function buildPayload(settings, profile, password) {
    const dns = {preset: settings.get_string('proxy-dns')};
    if (dns.preset === 'custom')
        dns.url = settings.get_string('proxy-dns-custom').trim();
    return {
        server: {
            type: profile.type,
            host: profile.host,
            port: profile.port,
            username: profile.username,
            password: profile.username ? password ?? '' : '',
            insecure: profile.type === 'https' && profile.insecure,
        },
        dns,
        udp: settings.get_string('proxy-udp'),
        ipv6: settings.get_boolean('proxy-ipv6'),
        bypass_lan: settings.get_boolean('proxy-bypass-lan'),
        bypass: parseBypass(settings.get_strv('proxy-bypass')).entries,
        log_level: settings.get_string('proxy-log-level'),
    };
}

/** @returns {string|null} why the custom DoH URL is unusable, or null */
export function validateDohUrl(url) {
    let uri;
    try {
        uri = GLib.Uri.parse(url.trim(), GLib.UriFlags.NONE);
    } catch (_) {
        return 'Not a valid URL';
    }
    if (uri.get_scheme() !== 'https')
        return 'Must start with https://';
    if (!isValidHost(uri.get_host() ?? ''))
        return 'Invalid host';
    return null;
}

function readText(path) {
    try {
        const [ok, bytes] = GLib.file_get_contents(path);
        return ok ? new TextDecoder().decode(bytes) : null;
    } catch (_) {
        return null;
    }
}

/** VERSION = n inside a helper script, or 0 */
export function helperVersion(path) {
    const m = /^VERSION = (\d+)$/m.exec(readText(path) ?? '');
    return m ? Number(m[1]) : 0;
}

let _bundledHelperVersion = null;
export function getBundledHelperVersion() {
    if (_bundledHelperVersion === null) {
        _bundledHelperVersion = helperVersion(
            GLib.build_filenamev([SYSTEM_DIR, 'alienware-proxy-helper']));
    }
    return _bundledHelperVersion;
}

/** @returns {string|null} path of the installed sing-box */
export function findSingBox() {
    return SING_BOX_PATHS.find(p => GLib.file_test(p, GLib.FileTest.IS_EXECUTABLE)) ?? null;
}

/**
 * 'no-singbox'  sing-box itself is missing
 * 'no-helper'   sing-box is there but the service/helper is not installed
 * 'outdated'    an older helper is installed; it still works, install.sh
 *               updates it
 * 'ready'
 *
 * Plain stat()s and one small read: cached for 60s across lock/unlock cycles.
 */
let _installStateCache = null;
let _installStateCacheAt = 0;
const INSTALL_STATE_TTL_US = 60 * 1000000;

export function invalidateInstallStateCache() {
    _installStateCache = null;
    _installStateCacheAt = 0;
}

export function installState() {
    const now = GLib.get_monotonic_time();
    if (_installStateCache !== null && (now - _installStateCacheAt) < INSTALL_STATE_TTL_US)
        return _installStateCache;

    let state = 'ready';
    if (!findSingBox())
        state = 'no-singbox';
    else if (!GLib.file_test(HELPER, GLib.FileTest.IS_EXECUTABLE) ||
        !GLib.file_test(UNIT_FILE, GLib.FileTest.EXISTS) ||
        !GLib.file_test(POLICY_FILE, GLib.FileTest.EXISTS))
        state = 'no-helper';
    else if (helperVersion(HELPER) < getBundledHelperVersion())
        state = 'outdated';

    if (state === 'ready') {
        _installStateCache = state;
        _installStateCacheAt = now;
    } else {
        _installStateCache = null;
        _installStateCacheAt = 0;
    }
    return state;
}

/**
 * The proxy can be turned on and off: an outdated helper still runs the
 * service, so a running proxy never loses its off switch before an update.
 */
export function isUsable(state) {
    return state === 'ready' || state === 'outdated';
}

/** @returns {boolean} dotted version `v` is `min` or newer ('' counts as new) */
export function versionAtLeast(v, min = MIN_SING_BOX) {
    const parse = s => (/^(\d+)\.(\d+)\.(\d+)/.exec(s) ?? []).slice(1).map(Number);
    const a = parse(v), b = parse(min);
    if (a.length !== 3)
        return true;  // unknown format: the helper's own check decides
    for (let i = 0; i < 3; i++) {
        if (a[i] !== b[i])
            return a[i] > b[i];
    }
    return true;
}

/** sing-box version string ("1.14.4"), '' if missing. Prefs only: spawns. */
export function singBoxVersion() {
    const path = findSingBox();
    if (!path)
        return '';
    try {
        const proc = Gio.Subprocess.new([path, 'version'],
            Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_SILENCE);
        const [, out] = proc.communicate_utf8(null, null);
        return /version\s+(\S+)/.exec(out ?? '')?.[1] ?? '';
    } catch (_) {
        return '';
    }
}
