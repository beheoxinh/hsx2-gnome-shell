#!/usr/bin/bash
# Removes everything install.sh added. sing-box itself stays installed.
#   pkexec /usr/bin/bash uninstall.sh
set -uo pipefail
[[ $EUID -eq 0 ]] || { echo "uninstall.sh must run as root" >&2; exit 1; }

systemctl disable --now alienware-proxy.service 2>/dev/null
rm -f /etc/systemd/system/alienware-proxy.service \
      /usr/local/libexec/alienware-proxy-helper \
      /usr/share/polkit-1/actions/org.hsx2coder.alienware.proxy.policy \
      /etc/polkit-1/rules.d/50-alienware-proxy.rules
rm -rf /etc/alienware-proxy /var/lib/alienware-proxy
systemctl daemon-reload
echo "alienware-proxy removed"
