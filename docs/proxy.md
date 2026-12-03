# System Proxy (sing-box)

Part of Gnome Customizer Manager → Quick Settings. A Quick Settings toggle
that sends **all** traffic of the machine through an HTTP, HTTPS or SOCKS5
proxy. It uses [sing-box](https://sing-box.sagernet.org) in TUN mode, so apps
that ignore proxy settings (CLI tools, games, Electron apps, Flatpaks) are
covered too.

## Setup

1. Settings → Gnome Customizer Manager → Quick Settings → **System Proxy**.
2. If sing-box or the service is missing, the group shows **Install** /
   **Set Up** / **Update**. The switch and the gear stay disabled until the
   service is ready. Install asks for your password once and runs
   `system/install.sh`:
   * sing-box (1.12 or newer) when it is missing or too old: from the
     distribution (dnf, pacman, zypper) or the official SagerNet repository
     (apt on Debian/Ubuntu, dnf when Fedora has none)
   * a `sing-box` system user when the package did not create one
   * `/usr/local/libexec/alienware-proxy-helper` (the only root code)
   * `/etc/systemd/system/alienware-proxy.service`
   * polkit action `org.hsx2coder.alienware.proxy.manage`, plus
     `/etc/polkit-1/rules.d/50-alienware-proxy.rules`, which lets the user
     who installed it turn the proxy on/off without a password while at the
     machine
   * `awproxy0` into firewalld's `trusted` zone / a ufw `allow in on
     awproxy0` rule when those firewalls run (see Troubleshooting)
3. Click the gear and add a server. A pasted `socks5://user@host:1080` in
   the Server field fills type, port and user. **Test** connects through
   the server (curl) without touching the running proxy and shows the exit
   IP.
4. Click **Connect** on the **Connection** row, or turn on **Show in Quick
   Settings** and use the Proxy tile. That switch only adds the tile; it
   does not connect. Connecting first checks the server (as **Test**
   does): a server that refuses the connection or the login is not
   turned on, so it cannot cut the network.

## Using it

* **Connection** row in preferences: Connect / Disconnect, with the live
  state of the service and the server in use.
* Click the **Proxy** tile in Quick Settings: on/off. The subtitle shows
  the server, or Connecting… / Failed.
* The arrow opens the server list (pick one; a running proxy switches at
  once) and **Proxy Settings**, which opens the gear dialog directly.
* A top bar icon (a globe with an arrow, `icons/alienware-proxy-symbolic.svg`)
  shows next to Wi-Fi and the battery while the proxy is on; Advanced → can
  be turned off. The tile and preferences use the same icon, so it is not
  mistaken for a NetworkManager VPN.
* The proxy keeps running across screen lock, logout and reboot until you
  turn it off, like a VPN. Turning the Quick Settings feature off in
  preferences also turns the proxy off.

## What the generated configuration does

| Traffic | Goes |
|---|---|
| Everything else | through the proxy |
| DNS (any resolver, including AdGuard Home's upstream queries) | hijacked, sent as DNS over HTTPS through the proxy (Cloudflare by default) |
| Local network (private ranges), when "Local network" is on | direct |
| "Go direct" domains / IP ranges | direct; their DNS uses the network's own DNS server (from resolved / resolv.conf, loopback resolvers skipped); remote DNS when there is none |
| Tailscale (100.64.0.0/10, fd7a:115c:a1e0::/48) | direct, never captured |
| The proxy server itself | direct (excluded from the TUN) |
| UDP | Automatic: through SOCKS5; refused at the first packet for HTTP proxies so browsers fall back from QUIC to TCP (DNS and LAN UDP excepted). Block / Direct available |
| IPv6 | refused at the SYN unless "IPv6 through the proxy" is on, so nothing leaks around the proxy and apps fall back to IPv4 at once |

The proxy host name is resolved once by the helper before sing-box starts
(it cannot be resolved through the tunnel it is building). TLS to an HTTPS
proxy still verifies the original host name.

The TUN uses 198.18.0.1/30 (a benchmarking range no LAN, VPN or Docker
bridge uses). The helper writes options for the installed sing-box version:
`dns_mode` from 1.14, `stack` only before 1.15 (deprecated, removed in 1.17).

When the network changes (Wi-Fi, docking, boot on another network) the
shell asks the helper to apply again, without a password prompt (skipped if
polkit would ask). The helper re-reads the network's DNS server and the
proxy's address and restarts sing-box only if the config changed.

## Security model

* Passwords live in the login keyring (libsecret), never in dconf.
* The shell and the preferences send the helper a small JSON description on
  stdin; the helper validates every field and writes the sing-box config
  itself (`/etc/alienware-proxy/config.json`, 0640 root:sing-box), runs
  `sing-box check`, then replaces the old file atomically. It can only choose
  which proxy the machine uses.
* The service runs as the `sing-box` user with `CAP_NET_ADMIN`,
  `CAP_NET_RAW`, `CAP_NET_BIND_SERVICE` and a read-only system.

## Troubleshooting

```bash
systemctl status alienware-proxy
journalctl -u alienware-proxy -f      # raise Log level in Advanced first
```

* Cloudflare "network or extension incompatible" / random resets on some
  sites: an IPv6 connection that the TUN accepted and then closed. Since
  helper version 2, IPv6 is refused before the handshake, so browsers fall
  back to IPv4 at once. Preferences show **Update** when the installed
  helper is older.
* Connected but nothing loads on another machine: a firewall dropping
  traffic coming in on `awproxy0`. install.sh trusts the interface in
  firewalld and ufw; for plain nftables/iptables rules allow input on
  `awproxy0`.
* "Go direct" intranet names do not resolve: check
  `jq .dns.servers /etc/alienware-proxy/config.json` (root) lists your
  network's DNS server. Only a loopback resolver configured means they go
  through the remote DNS.
* A Cloudflare checkbox or captcha on every site is the proxy IP's
  reputation (datacenter ranges are challenged more), not the setup.

Remove everything: gear → Advanced → **Remove proxy service** (or
`pkexec bash system/uninstall.sh`). sing-box itself stays installed.

## Files

`modules/alienware-gnome-customizer-manager@hsx2coder/subsystems/proxy/`

| File | Runs in | Role |
|---|---|---|
| `common.js` | both | constants, profile parsing, payload, install state |
| `indicator.js` | shell | toggle, top bar icon, systemd D-Bus watch, re-apply |
| `prefs.js` | prefs | Quick Settings group, gear dialog |
| `secrets.js` | both | keyring |
| `helperClient.js` | both | pkexec helper/installer, curl test |
| `system/alienware-proxy-helper` | root | validate, render, apply, start, stop |
| `system/*.service, *.policy, *.rules.in, install.sh, uninstall.sh` | root | installation |

Tests: `gjs -m tests/run.js` (`tests/test-proxy-common.js` renders configs
with the helper and runs `sing-box check` on them).
