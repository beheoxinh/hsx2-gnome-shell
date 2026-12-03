// System proxy: profile parsing, payload building and the root helper's
// config generation (render needs no root). Headless, no shell API.
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

import {
    BUNDLED_HELPER_VERSION, SYSTEM_DIR, buildPayload, describeProfile, installState,
    parseBypass, parseProfiles, validateDohUrl, validateProfile,
} from '../modules/alienware-gnome-customizer-manager@hsx2coder/subsystems/proxy/common.js';

const GCM = 'org.gnome.shell.extensions.gnome-customizer-manager';
const HELPER = GLib.build_filenamev([SYSTEM_DIR, 'alienware-proxy-helper']);

function assert(cond, msg) {
    if (!cond)
        throw new Error(msg);
}

function eq(a, b, msg) {
    if (JSON.stringify(a) !== JSON.stringify(b))
        throw new Error(`${msg}: ${JSON.stringify(a)} !== ${JSON.stringify(b)}`);
}

function memorySettings() {
    const dir = GLib.build_filenamev([SYSTEM_DIR, '..', '..', '..', 'schemas']);
    const source = Gio.SettingsSchemaSource.new_from_directory(dir,
        Gio.SettingsSchemaSource.get_default(), false);
    return new Gio.Settings({
        settings_schema: source.lookup(GCM, false),
        backend: Gio.memory_settings_backend_new(),
    });
}

/** Run the helper with JSON on stdin: [exit status, stdout, stderr]. */
function helper(command, input) {
    const proc = Gio.Subprocess.new(['python3', '-I', HELPER, command],
        Gio.SubprocessFlags.STDIN_PIPE | Gio.SubprocessFlags.STDOUT_PIPE |
        Gio.SubprocessFlags.STDERR_PIPE);
    const [, out, err] = proc.communicate_utf8(input, null);
    proc.wait(null);
    return [proc.get_exit_status(), out, err];
}

function singBoxCheck(config) {
    if (!GLib.file_test('/usr/bin/sing-box', GLib.FileTest.IS_EXECUTABLE))
        return;  // not installed on this machine: render is still checked
    const [fd, path] = GLib.file_open_tmp('proxy-test-XXXXXX.json');
    GLib.close(fd);
    try {
        GLib.file_set_contents(path, config);
        const proc = Gio.Subprocess.new(['/usr/bin/sing-box', 'check', '-c', path],
            Gio.SubprocessFlags.STDERR_PIPE);
        const [, , err] = proc.communicate_utf8(null, null);
        assert(proc.get_successful(), `sing-box check failed: ${err}`);
    } finally {
        GLib.unlink(path);
    }
}

const socks = {id: 'a', name: 'Work', type: 'socks5', host: '10.0.0.5', port: 1080, username: 'u', insecure: false, updated: 1};

export default [
    ['validateProfile accepts good servers and names the problem otherwise', () => {
        eq(validateProfile(socks), null, 'socks');
        eq(validateProfile({...socks, type: 'https', host: 'proxy.example.com', port: 443}), null, 'https');
        eq(validateProfile({...socks, host: '2001:db8::1'}), null, 'ipv6');
        assert(validateProfile({...socks, type: 'ftp'}), 'type');
        assert(validateProfile({...socks, host: 'bad host'}), 'host with space');
        assert(validateProfile({...socks, host: ''}), 'empty host');
        assert(validateProfile({...socks, port: 0}), 'port 0');
        assert(validateProfile({...socks, port: 70000}), 'port too big');
        assert(validateProfile({...socks, username: 'a\nb'}), 'control char');
    }],
    ['parseProfiles drops broken entries and duplicate ids', () => {
        const list = parseProfiles(JSON.stringify([
            socks, {...socks}, {...socks, id: 'b', host: 'x y'}, null, {id: 'c', type: 'http', host: 'h.io', port: '3128'},
        ]));
        eq(list.map(p => p.id), ['a', 'c'], 'ids');
        eq(list[1].port, 3128, 'port string becomes number');
        eq(parseProfiles('not json'), [], 'garbage');
        eq(parseProfiles('{}'), [], 'not a list');
    }],
    ['describeProfile brackets IPv6', () => {
        eq(describeProfile(socks), 'socks5://10.0.0.5:1080', 'v4');
        eq(describeProfile({...socks, host: '2001:db8::1'}), 'socks5://[2001:db8::1]:1080', 'v6');
    }],
    ['parseBypass normalizes like the helper and reports bad entries', () => {
        const {entries, invalid} = parseBypass(['*.Example.com', '.vn', '192.168.50.0/24',
            'example.com', '# comment', '', '10.1.2.3', '2001:db8::/32', 'bad entry', '1.2.3.4/40']);
        eq(entries, ['example.com', 'vn', '192.168.50.0/24', '10.1.2.3', '2001:db8::/32'], 'entries');
        eq(invalid, ['bad entry', '1.2.3.4/40'], 'invalid');
    }],
    ['validateDohUrl wants https with a host', () => {
        eq(validateDohUrl('https://dns.nextdns.io/abc'), null, 'ok');
        assert(validateDohUrl('http://dns.example/dns-query'), 'http');
        assert(validateDohUrl('nonsense'), 'garbage');
    }],
    ['buildPayload follows the settings and keeps the password only with a user', () => {
        const s = memorySettings();
        s.set_string('proxy-udp', 'direct');
        s.set_strv('proxy-bypass', ['*.vn', 'bad entry']);
        s.set_string('proxy-dns', 'custom');
        s.set_string('proxy-dns-custom', ' https://dns.example/q ');
        const p = buildPayload(s, socks, 'secret');
        eq(p.server, {type: 'socks5', host: '10.0.0.5', port: 1080, username: 'u', password: 'secret', insecure: false}, 'server');
        eq(p.udp, 'direct', 'udp');
        eq(p.bypass, ['vn'], 'invalid bypass entries are dropped');
        eq(p.dns, {preset: 'custom', url: 'https://dns.example/q'}, 'dns');
        eq(p.ipv6, false, 'ipv6 default');
        eq(p.bypass_lan, true, 'lan default');
        eq(buildPayload(s, {...socks, username: ''}, 'secret').server.password, '', 'no user, no password');
        eq(buildPayload(s, {...socks, insecure: true}, '').server.insecure, false, 'insecure is https only');
    }],
    ['helper renders a config sing-box accepts, from a JS payload', () => {
        const s = memorySettings();
        s.set_strv('proxy-bypass', ['vn', '203.0.113.0/24']);
        for (const [profile, udp] of [[socks, 'auto'],
            [{...socks, type: 'https', host: '198.51.100.7', port: 443, username: '', insecure: true}, 'block'],
            [{...socks, type: 'http', host: '198.51.100.8', port: 3128}, 'auto']]) {
            s.set_string('proxy-udp', udp);
            const [status, out, err] = helper('render', JSON.stringify(buildPayload(s, profile, 'pw')));
            eq(status, 0, `render ${profile.type}: ${err}`);
            const cfg = JSON.parse(out);
            const proxy = cfg.outbounds.find(o => o.tag === 'proxy');
            eq(proxy.server, profile.host, 'server ip');
            eq(proxy.type, profile.type === 'socks5' ? 'socks' : 'http', 'outbound type');
            const tun = cfg.inbounds[0];
            assert(tun.route_exclude_address.includes(`${profile.host}/32`), 'proxy server excluded from the tun');
            assert(tun.route_exclude_address.includes('100.64.0.0/10'), 'tailscale excluded');
            const rules = cfg.route.rules;
            assert(rules.some(r => r.domain_suffix?.includes('vn') && r.outbound === 'direct'), 'domain bypass');
            assert(rules.some(r => r.ip_cidr?.includes('203.0.113.0/24')), 'cidr bypass');
            const udpBlocked = rules.some(r => r.network === 'udp' && r.action === 'reject');
            eq(udpBlocked, profile.type !== 'socks5', `udp ${udp} for ${profile.type}`);
            singBoxCheck(out);
        }
    }],
    ['IPv6 off: rejected before sniff, so the SYN is refused and apps fall back to IPv4', () => {
        // reject after sniff only closes an already established connection:
        // browsers see a reset mid-TLS and never retry over IPv4
        const s = memorySettings();
        const [status, out, err] = helper('render', JSON.stringify(buildPayload(s, socks, 'pw')));
        eq(status, 0, `render: ${err}`);
        const rules = JSON.parse(out).route.rules;
        const sniff = rules.findIndex(r => r.action === 'sniff');
        const reject6 = rules.findIndex(r => r.ip_version === 6 && r.action === 'reject');
        assert(reject6 >= 0 && reject6 < sniff, `v6 reject (${reject6}) must precede sniff (${sniff})`);
        const lan6 = rules.findIndex(r => r.ip_version === 6 && r.ip_is_private && r.outbound === 'direct');
        assert(lan6 >= 0 && lan6 < reject6, 'private IPv6 stays reachable when the LAN is bypassed');
        s.set_boolean('proxy-ipv6', true);
        const on = JSON.parse(helper('render', JSON.stringify(buildPayload(s, socks, 'pw')))[1]).route.rules;
        assert(!on.some(r => r.ip_version === 6 && r.action === 'reject'), 'IPv6 on: nothing rejected');
    }],
    ['helper refuses bad input with exit 2', () => {
        for (const bad of ['', 'nope', '[]', '{"server":{"type":"http","host":"a b","port":1}}',
            '{"server":{"type":"http","host":"ok.io","port":true}}',
            '{"server":{"type":"socks5","host":"ok.io","port":1},"udp":"sideways"}',
            '{"server":{"type":"socks5","host":"ok.io","port":1},"bypass":["$(reboot)"]}',
            '{"server":{"type":"socks5","host":"ok.io","port":1},"dns":{"preset":"custom","url":"http://x"}}']) {
            const [status] = helper('render', bad);
            eq(status, 2, `input ${bad}`);
        }
        eq(helper('apply', '{}')[0], 2, 'apply without root');
    }],
    ['bundled helper version matches installState expectations', () => {
        assert(BUNDLED_HELPER_VERSION >= 1, 'version parsed from the helper');
        assert(['no-singbox', 'no-helper', 'outdated', 'ready'].includes(installState()), 'state');
    }],
];
