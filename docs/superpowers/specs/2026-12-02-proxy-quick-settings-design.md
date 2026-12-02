# Quick Settings system proxy — design

## Intent

Turn a whole-machine proxy (HTTP, HTTPS or SOCKS5) on and off from Quick
Settings, configured from Settings → Gnome Customizer Manager → Quick
Settings. The feature is enabled only when sing-box is installed; otherwise
the user is told to install it and the switch is disabled. A gear opens a
sing-box configuration popup.

## Goals / non-goals

* Goals: every app's traffic goes through the proxy; DNS does not leak;
  Tailscale, LAN and AdGuard Home keep working; one click to toggle;
  passwords never in dconf; no root code beyond one small validated helper.
* Non-goals: per-app routing, subscription/VMess/Trojan protocols, rule
  sets, editing raw sing-box JSON.
* Anti-goals: the shell running a privileged process; a config file the
  user can inject into root; the proxy silently stopping on screen lock.

## Approaches considered

| | How | Trade-off |
|---|---|---|
| **A. sing-box TUN (chosen)** | system service, TUN + auto_route | Covers every app and DNS; needs root setup once |
| B. GNOME proxy settings (gsettings org.gnome.system.proxy) | no root | Only apps that honour it; no SOCKS auth; DNS leaks |
| C. proxychains / env vars | per process | Not system-wide |

The user picked A.

## Decisions

* **Process split**: shell toggle ↔ pkexec ↔ `alienware-proxy-helper`
  (python3 -I, root) ↔ `alienware-proxy.service` (sing-box as user
  `sing-box`). The helper takes a JSON payload on stdin, validates it and
  renders the config; it never accepts a config.
* **State** comes from systemd over D-Bus (Unit.ActiveState
  PropertiesChanged after Manager.Subscribe); no polling.
* **Persistence**: `systemctl enable` so the proxy survives reboot;
  `disable()` of the extension (every lock) leaves it running.
* **Re-apply**: settings changes while running are debounced 800 ms, and
  skipped when the payload is identical to the last one applied.
* **DNS**: `dns_mode: disabled` on the TUN so AdGuard Home stays the system
  resolver; a `protocol: dns → hijack-dns` route rule sends every DNS packet
  to sing-box, which answers through DoH over the proxy. The DoH server is an
  IP literal with `server_name`, so no bootstrap lookup is needed.
* **Proxy host** is resolved by the helper at apply time and excluded from
  the TUN (`route_exclude_address`), avoiding a resolve-through-itself loop.
* **IPv6** is always captured and rejected unless enabled, so dual-stack
  networks do not leak.
* **UDP auto**: SOCKS5 relays UDP; for HTTP proxies UDP is rejected so QUIC
  falls back to TCP immediately.
* **Polkit**: auth_admin_keep by default; install.sh adds a rules file that
  allows the installing user (local + active) without a password.
* **Deep link**: the toggle writes `prefs-target`
  (`<module uuid>/quick-settings/proxy`) in the suite schema, then opens
  preferences; suite prefs reads and clears it (also on change while open),
  GCM prefs opens on that section and the group opens the dialog.

## Verification done

* `tests/test-proxy-common.js`: validation, payload, helper render for
  socks5/https/http, `sing-box check` on the output, helper rejects bad input.
* Generated config run unprivileged with the TUN swapped for a local mixed
  inbound, chained to a local authenticated SOCKS5 server: traffic flows,
  password with space and quote works; `testProfile` reports the exit IP and
  a clear auth error.
* Preferences group and dialog driven through AT-SPI.

Not verified here (needs root and a shell restart): installing the service,
the TUN itself, and the shell toggle in a live session.
