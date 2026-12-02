#!/usr/bin/bash
# Installs the root half of the Quick Settings proxy. Run through
#   pkexec /usr/bin/bash install.sh <this directory>
# Safe to run again: it is also how an outdated helper is updated.
set -euo pipefail

src=${1:-$(dirname "$(readlink -f "$0")")}
user=${PKEXEC_UID:+$(id -nu "$PKEXEC_UID")}
user=${user:-${SUDO_USER:-}}

[[ $EUID -eq 0 ]] || { echo "install.sh must run as root" >&2; exit 1; }
for f in alienware-proxy-helper alienware-proxy.service \
         org.hsx2coder.alienware.proxy.policy 50-alienware-proxy.rules.in; do
    [[ -f $src/$f ]] || { echo "missing $src/$f" >&2; exit 1; }
done

if [[ ! -x /usr/bin/sing-box ]]; then
    echo "Installing sing-box..."
    dnf install -y sing-box
fi
getent group sing-box >/dev/null || systemd-sysusers
getent passwd sing-box >/dev/null || {
    echo "user sing-box is missing after installing sing-box" >&2; exit 1; }

install -D -m 0755 -o root -g root "$src/alienware-proxy-helper" \
    /usr/local/libexec/alienware-proxy-helper
install -D -m 0644 -o root -g root "$src/alienware-proxy.service" \
    /etc/systemd/system/alienware-proxy.service
install -D -m 0644 -o root -g root "$src/org.hsx2coder.alienware.proxy.policy" \
    /usr/share/polkit-1/actions/org.hsx2coder.alienware.proxy.policy

if [[ -n $user && $user =~ ^[A-Za-z0-9._-]+$ && $user != root ]]; then
    tmp=$(mktemp)
    sed "s/@USER@/$user/" "$src/50-alienware-proxy.rules.in" > "$tmp"
    install -D -m 0644 -o root -g root "$tmp" /etc/polkit-1/rules.d/50-alienware-proxy.rules
    rm -f "$tmp"
fi

install -d -m 0750 -o root -g sing-box /etc/alienware-proxy
systemctl daemon-reload
command -v restorecon >/dev/null && restorecon -R /usr/local/libexec/alienware-proxy-helper \
    /etc/systemd/system/alienware-proxy.service /etc/alienware-proxy 2>/dev/null || true

echo "alienware-proxy installed (helper version $(/usr/local/libexec/alienware-proxy-helper version))"
