// System proxy: profile parsing, payload building and the root helper's
// config generation (render needs no root). Headless, no shell API.
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

import {
    SYSTEM_DIR, buildPayload, describeProfile, getBundledHelperVersion, installState, isUsable,
    parseBypass, parseProfiles, validateDohUrl, validateProfile, versionAtLeast,
} from '../modules/alienware-gnome-customizer-manager@hsx2coder/subsystems/proxy/common.js';
import {checkServer} from '../modules/alienware-gnome-customizer-manager@hsx2coder/subsystems/proxy/helperClient.js';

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

/**
 * Run the helper with JSON on stdin: [exit status, stdout, stderr].
 * resolv: contents of the resolv.conf it reads the network's DNS from.
 */
function helper(command, input, {args = [], resolv = null} = {}) {
    const launcher = new Gio.SubprocessLauncher({
        flags: Gio.SubprocessFlags.STDIN_PIPE | Gio.SubprocessFlags.STDOUT_PIPE |
            Gio.SubprocessFlags.STDERR_PIPE,
    });
    let tmp = null;
    if (resolv !== null) {
        const [fd, path] = GLib.file_open_tmp('proxy-resolv-XXXXXX');
        GLib.close(fd);
        GLib.file_set_contents(path, resolv);
        launcher.setenv('ALIENWARE_PROXY_RESOLV', path, true);
        tmp = path;
    }
    const proc = launcher.spawnv(['python3', '-I', HELPER, command, ...args]);
    const [, out, err] = proc.communicate_utf8(input, null);
    if (tmp)
        GLib.unlink(tmp);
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
            const udpBlocked = rules.some(r => r.action === 'reject' &&
                r.rules?.some(m => m.network === 'udp'));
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
        // DNS to an IPv6 resolver is answered, not refused (and not sent direct)
        const dns6 = rules.findIndex(r => r.ip_version === 6 && r.port === 53 && r.action === 'hijack-dns');
        assert(dns6 >= 0 && dns6 < lan6, `v6 DNS hijack (${dns6}) must come first`);
        s.set_boolean('proxy-ipv6', true);
        const on = JSON.parse(helper('render', JSON.stringify(buildPayload(s, socks, 'pw')))[1]).route.rules;
        assert(!on.some(r => r.ip_version === 6 && r.action === 'reject'), 'IPv6 on: nothing rejected');
    }],
    ['rejects never turn into silent drops', () => {
        // without no_drop sing-box drops after 50 rejects in 30 s: apps then
        // hang until a timeout instead of falling back at once
        const s = memorySettings();
        s.set_string('proxy-udp', 'block');
        const rules = JSON.parse(helper('render', JSON.stringify(buildPayload(s, socks, 'pw')))[1]).route.rules;
        const rejects = rules.filter(r => r.action === 'reject');
        eq(rejects.length, 2, 'IPv6 and UDP rejects');
        assert(rejects.every(r => r.no_drop === true), 'no_drop on every reject');
    }],
    ['UDP block refuses QUIC before sniff but keeps DNS and the LAN', () => {
        const s = memorySettings();
        const http = {...socks, type: 'http', port: 3128};
        const rules = JSON.parse(helper('render', JSON.stringify(buildPayload(s, http, 'pw')))[1]).route.rules;
        const sniff = rules.findIndex(r => r.action === 'sniff');
        const udp = rules.findIndex(r => r.action === 'reject' && r.rules?.some(m => m.network === 'udp'));
        assert(udp >= 0 && udp < sniff, `UDP reject (${udp}) must precede sniff (${sniff})`);
        const match = rules[udp];
        eq(match.mode, 'and', 'all conditions');
        assert(match.rules.some(m => m.port === 53 && m.invert), 'DNS still reaches hijack-dns');
        assert(match.rules.some(m => m.ip_is_private && m.invert), 'LAN UDP stays direct');
        s.set_boolean('proxy-bypass-lan', false);
        const noLan = JSON.parse(helper('render', JSON.stringify(buildPayload(s, http, 'pw')))[1]).route.rules;
        assert(!noLan.find(r => r.rules?.some(m => m.network === 'udp')).rules.some(m => m.ip_is_private),
            'LAN not bypassed: LAN UDP is refused too');
    }],
    ['go-direct domains use the network DNS, never DHCP discovery or a loopback resolver', () => {
        const s = memorySettings();
        s.set_strv('proxy-bypass', ['corp.example']);
        const payload = JSON.stringify(buildPayload(s, socks, 'pw'));
        const render = resolv => JSON.parse(helper('render', payload, {resolv})[1]);

        // AdGuard Home / resolved stub on loopback are skipped (their upstream
        // queries come back through the TUN), IPv4 first, scoped v6 ignored
        let cfg = render('nameserver 127.0.0.1\nnameserver 127.0.0.53\nnameserver fe80::1%wlan0\n' +
            'nameserver 2001:db8::53\nnameserver 10.15.16.70\nsearch corp.example\n');
        assert(!cfg.dns.servers.some(d => d.type === 'dhcp'), 'no DHCP server (times out on many networks)');
        const local = cfg.dns.servers.find(d => d.tag === 'local');
        eq([local.type, local.server], ['udp', '10.15.16.70'], 'local server');
        eq(cfg.dns.rules, [{domain_suffix: ['corp.example'], server: 'local'}], 'dns rule');
        eq(cfg.route.default_domain_resolver, 'local', 'default resolver');
        singBoxCheck(JSON.stringify(cfg));

        // only a loopback resolver known: everything goes to the remote DNS
        cfg = render('nameserver 127.0.0.53\n');
        eq(cfg.dns.servers.map(d => d.tag), ['remote'], 'no local server');
        eq(cfg.dns.rules, [], 'no dns rule');
        eq(cfg.route.default_domain_resolver, 'remote', 'default resolver falls back');
        singBoxCheck(JSON.stringify(cfg));
    }],
    ['TUN address stays clear of Docker, Podman and LAN ranges', () => {
        const cfg = JSON.parse(helper('render', JSON.stringify(buildPayload(memorySettings(), socks, 'pw')))[1]);
        const v4 = cfg.inbounds[0].address.find(a => !a.includes(':'));
        const [a, b] = v4.split('.').map(Number);
        assert(!(a === 172 && b >= 16 && b <= 31) && a !== 10 && !(a === 192 && b === 168),
            `${v4} is a private range Docker or a LAN may use`);
    }],
    ['config follows the installed sing-box version', () => {
        const payload = JSON.stringify(buildPayload(memorySettings(), socks, 'pw'));
        const tun = v => JSON.parse(helper('render', payload, {args: [v]})[1]).inbounds[0];
        eq([tun('1.12.0').stack, tun('1.12.0').dns_mode], ['system', undefined], '1.12: no dns_mode yet');
        eq([tun('1.14.4').stack, tun('1.14.4').dns_mode], ['system', 'disabled'], '1.14');
        // stack is deprecated in 1.15 and refused from 1.17
        eq([tun('1.15.0').stack, tun('1.15.0').dns_mode], [undefined, 'disabled'], '1.15');
        eq(helper('render', payload, {args: ['1.2']})[0], 2, 'bad version');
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
    ['versionAtLeast compares sing-box versions numerically', () => {
        assert(versionAtLeast('1.14.4'), '1.14.4');
        assert(versionAtLeast('1.12.0'), 'exact minimum');
        assert(versionAtLeast('1.15.0-beta.2'), 'pre-release of a newer one');
        assert(!versionAtLeast('1.11.9'), '1.11');
        assert(!versionAtLeast('1.9.20'), 'not a string compare');
        assert(versionAtLeast('2.0.0', '1.12.0'), 'major');
        assert(versionAtLeast(''), 'unknown: the helper decides');
    }],
    ['an outdated helper keeps the proxy switchable', () => {
        assert(isUsable('ready') && isUsable('outdated'), 'usable');
        assert(!isUsable('no-helper') && !isUsable('no-singbox'), 'not usable');
    }],
    ['checkServer refuses a server that does not answer', async () => {
        if (!GLib.find_program_in_path('curl'))
            return;
        // port 1 on loopback: connection refused at once (curl exit 7)
        const dead = {...socks, host: '127.0.0.1', port: 1, username: ''};
        const why = await checkServer(dead, '');
        assert(why && /connect/i.test(why), `dead server reported: ${why}`);
    }],
    ['bundled helper version matches installState expectations', () => {
        assert(getBundledHelperVersion() >= 1, 'version parsed from the helper');
        assert(['no-singbox', 'no-helper', 'outdated', 'ready'].includes(installState()), 'state');
    }],
];
