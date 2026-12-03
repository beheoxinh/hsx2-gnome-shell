#!/usr/bin/env bash
# Removes everything install.sh added. sing-box itself (and its repository,
# when install.sh added one) stays installed.
#   pkexec bash uninstall.sh
set -uo pipefail
export PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
[[ $EUID -eq 0 ]] || { echo "uninstall.sh must run as root" >&2; exit 1; }
iface=awproxy0

systemctl disable --now alienware-proxy.service 2>/dev/null
rm -f /etc/systemd/system/alienware-proxy.service \
      /usr/local/libexec/alienware-proxy-helper \
      /usr/share/polkit-1/actions/org.hsx2coder.alienware.proxy.policy \
      /etc/polkit-1/rules.d/50-alienware-proxy.rules
rm -rf /etc/alienware-proxy /var/lib/alienware-proxy

if command -v firewall-cmd >/dev/null && firewall-cmd --state >/dev/null 2>&1; then
    firewall-cmd --quiet --permanent --zone=trusted --remove-interface="$iface" 2>/dev/null
    firewall-cmd --quiet --zone=trusted --remove-interface="$iface" 2>/dev/null
fi
if command -v ufw >/dev/null && ufw status 2>/dev/null | grep -q '^Status: active'; then
    ufw delete allow in on "$iface" >/dev/null 2>&1
fi

systemctl daemon-reload
echo "alienware-proxy removed"
