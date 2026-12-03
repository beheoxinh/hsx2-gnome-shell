#!/usr/bin/env bash
# Installs the root half of the Quick Settings proxy. Run through
#   pkexec bash install.sh <this directory>
# Safe to run again: it is also how an outdated helper is updated.
#
# Works on Fedora/RHEL (dnf), Debian/Ubuntu (apt), Arch (pacman) and
# openSUSE (zypper). sing-box comes from the distribution when it has it,
# otherwise from the official SagerNet repository
# (https://sing-box.sagernet.org/installation/package-manager/).
set -euo pipefail
export PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin

src=${1:-$(dirname "$(readlink -f "$0")")}
user=${PKEXEC_UID:+$(id -nu "$PKEXEC_UID")}
user=${user:-${SUDO_USER:-}}
min_version=1.12.0
iface=awproxy0

die() { echo "$*" >&2; exit 1; }

[[ $EUID -eq 0 ]] || die "install.sh must run as root"
for f in alienware-proxy-helper alienware-proxy.service \
         org.hsx2coder.alienware.proxy.policy 50-alienware-proxy.rules.in; do
    [[ -f $src/$f ]] || die "missing $src/$f"
done
# the helper's interpreter (#!/usr/bin/python3 -I)
[[ -x /usr/bin/python3 ]] || die "python3 is needed (/usr/bin/python3): install it with your package manager"
command -v systemctl >/dev/null || die "systemd is needed"

find_sing_box() {
    local p
    for p in /usr/bin/sing-box /usr/local/bin/sing-box; do
        [[ -x $p ]] && { echo "$p"; return 0; }
    done
    return 1
}

# 0 when the installed sing-box is at least $min_version
version_ok() {
    local sb v
    sb=$(find_sing_box) || return 1
    v=$("$sb" version 2>/dev/null | sed -n 's/^sing-box version \([0-9][0-9.]*\).*/\1/p' | head -n1)
    [[ -n $v ]] || return 0   # unknown format: let the helper's check decide
    [[ $(printf '%s\n%s\n' "$min_version" "$v" | sort -V | head -n1) == "$min_version" ]]
}

fetch() {   # url file
    if command -v curl >/dev/null; then
        curl -fsSL --retry 2 -o "$2" "$1"
    elif command -v wget >/dev/null; then
        wget -qO "$2" "$1"
    else
        die "curl or wget is needed to add the sing-box repository"
    fi
}

sagernet_dnf() {
    echo "Adding the SagerNet repository..."
    if dnf --version 2>/dev/null | grep -q '^dnf5'; then
        dnf config-manager addrepo --overwrite --from-repofile=https://sing-box.app/sing-box.repo
    else
        dnf -y install dnf-plugins-core >/dev/null 2>&1 || true
        dnf config-manager --add-repo https://sing-box.app/sing-box.repo
    fi
}

sagernet_apt() {
    echo "Adding the SagerNet repository..."
    install -d -m 0755 /etc/apt/keyrings
    fetch https://sing-box.app/gpg.key /etc/apt/keyrings/sagernet.asc
    chmod a+r /etc/apt/keyrings/sagernet.asc
    cat > /etc/apt/sources.list.d/sagernet.sources <<'EOF'
Types: deb
URIs: https://deb.sagernet.org/
Suites: *
Components: *
Enabled: yes
Signed-By: /etc/apt/keyrings/sagernet.asc
EOF
    apt-get update
}

install_sing_box() {
    echo "Installing sing-box..."
    if command -v dnf >/dev/null; then
        # Fedora's own repositories (or terra) first, then the vendor's
        if ! { dnf install -y sing-box && version_ok; }; then
            sagernet_dnf
            dnf install -y --refresh sing-box
            dnf upgrade -y --refresh sing-box   # an old copy was already installed
        fi
    elif command -v apt-get >/dev/null; then
        export DEBIAN_FRONTEND=noninteractive
        # Debian/Ubuntu do not package a current sing-box
        [[ -f /etc/apt/sources.list.d/sagernet.sources ]] || sagernet_apt
        apt-get install -y sing-box
    elif command -v pacman >/dev/null; then
        pacman -S --noconfirm sing-box
    elif command -v zypper >/dev/null; then
        zypper --non-interactive install sing-box
    else
        die "Install sing-box $min_version or newer yourself (https://sing-box.sagernet.org/installation/package-manager/), then click Set Up again"
    fi
}

if ! find_sing_box >/dev/null || ! version_ok; then
    install_sing_box
fi
sing_box=$(find_sing_box) || die "sing-box is still missing after installing it"
version_ok || die "sing-box $("$sing_box" version | head -n1) is older than $min_version; update it and click Update again"

# the service runs as an unprivileged sing-box user. Fedora/Arch packages
# create it (sysusers.d); the vendor .deb does not
command -v systemd-sysusers >/dev/null && systemd-sysusers >/dev/null 2>&1 || true
getent group sing-box >/dev/null || groupadd --system sing-box
if ! getent passwd sing-box >/dev/null; then
    nologin=$(command -v nologin || echo /usr/sbin/nologin)
    useradd --system --gid sing-box --no-create-home --home-dir /var/lib/sing-box \
        --shell "$nologin" --comment "sing-box service" sing-box
fi

install -D -m 0755 -o root -g root "$src/alienware-proxy-helper" \
    /usr/local/libexec/alienware-proxy-helper
tmp=$(mktemp)
trap 'rm -f "$tmp"' EXIT
sed "s#/usr/bin/sing-box#$sing_box#g" "$src/alienware-proxy.service" > "$tmp"
install -D -m 0644 -o root -g root "$tmp" /etc/systemd/system/alienware-proxy.service
install -D -m 0644 -o root -g root "$src/org.hsx2coder.alienware.proxy.policy" \
    /usr/share/polkit-1/actions/org.hsx2coder.alienware.proxy.policy

if [[ -n $user && $user =~ ^[A-Za-z0-9._-]+$ && $user != root ]]; then
    sed "s/@USER@/$user/" "$src/50-alienware-proxy.rules.in" > "$tmp"
    install -D -m 0644 -o root -g root "$tmp" /etc/polkit-1/rules.d/50-alienware-proxy.rules
fi

install -d -m 0750 -o root -g sing-box /etc/alienware-proxy
# an older helper's config may use options this sing-box no longer takes;
# the helper writes a fresh one on the next connect
if [[ -f /etc/alienware-proxy/config.json ]] &&
   ! "$sing_box" check -c /etc/alienware-proxy/config.json >/dev/null 2>&1; then
    systemctl disable --now alienware-proxy.service 2>/dev/null || true
    rm -f /etc/alienware-proxy/config.json
fi

# The TUN hands connections to sing-box through the kernel, so a firewall
# that refuses incoming traffic on unknown interfaces (firewalld's public
# zone, ufw's default deny) would cut every connection. Only local apps can
# send into the TUN, so trusting it opens nothing to the network.
if command -v firewall-cmd >/dev/null && firewall-cmd --state >/dev/null 2>&1; then
    firewall-cmd --quiet --permanent --zone=trusted --change-interface="$iface" || true
    firewall-cmd --quiet --zone=trusted --change-interface="$iface" || true
fi
if command -v ufw >/dev/null && ufw status 2>/dev/null | grep -q '^Status: active'; then
    ufw allow in on "$iface" comment alienware-proxy >/dev/null || true
fi

systemctl daemon-reload
if command -v restorecon >/dev/null; then
    restorecon -R /usr/local/libexec/alienware-proxy-helper \
        /etc/systemd/system/alienware-proxy.service /etc/alienware-proxy 2>/dev/null || true
fi

echo "alienware-proxy installed (helper version $(/usr/local/libexec/alienware-proxy-helper version), $("$sing_box" version | head -n1))"
