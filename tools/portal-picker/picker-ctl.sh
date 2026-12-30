#!/usr/bin/env bash
# Route this user's portal file dialogs to the custom picker, and back.
# The "Custom Picker" page of Window Application Manager runs this.
#   picker-ctl.sh enable|disable [--later]   (--later: at the next login)
#   picker-ctl.sh status | log | install-files
#   picker-ctl.sh force-gtk on|off    (GTK apps too; needs a new login)
set -euo pipefail

HERE=$(cd "$(dirname "$(readlink -f "$0")")" && pwd)
NAME=org.freedesktop.impl.portal.desktop.hsx2
DATA=${XDG_DATA_HOME:-$HOME/.local/share}
CONFIG=${XDG_CONFIG_HOME:-$HOME/.config}
STATE=${XDG_STATE_HOME:-$HOME/.local/state}
PORTAL=$DATA/xdg-desktop-portal/portals/hsx2.portal
SERVICE=$DATA/dbus-1/services/$NAME.service
DESKTOP=$DATA/applications/$NAME.desktop
MARK='# written by hsx2 picker-ctl.sh'
GTK_ENV=$CONFIG/environment.d/50-hsx2-portal.conf
GJS_BIN=$(command -v gjs 2>/dev/null || echo /usr/bin/gjs)
ENV_BIN=$(command -v env 2>/dev/null || echo /usr/bin/env)

# Resolve the portals.conf name xdg-desktop-portal checks FIRST for this
# session (portals.conf(5)): e.g. ubuntu-portals.conf on Ubuntu (ubuntu:GNOME),
# pop-portals.conf on Pop!_OS (pop:GNOME), gnome-portals.conf on stock GNOME.
desktop_tags() {
    local raw=${XDG_CURRENT_DESKTOP:-GNOME} token clean
    local IFS=':'
    for token in $raw; do
        clean=$(printf '%s' "$token" | tr '[:upper:]' '[:lower:]' | tr -cd 'a-z0-9_-')
        [[ -n $clean ]] && printf '%s\n' "$clean"
    done
}

PRIMARY_TAG=""
IFS= read -r PRIMARY_TAG < <(desktop_tags) || true
PRIMARY_TAG=${PRIMARY_TAG:-gnome}
CONF=$CONFIG/xdg-desktop-portal/${PRIMARY_TAG}-portals.conf

# Find the system portals.conf to inherit from across XDG_DATA_DIRS, /etc/xdg,
# and /usr/share (covers Fedora, Ubuntu, Debian, Arch, openSUSE, NixOS, etc.).
find_system_conf() {
    local -a tags=() dirs=()
    local tag dir candidate
    while IFS= read -r tag; do tags+=("$tag"); done < <(desktop_tags)
    tags+=(gnome)

    local IFS=':'
    for dir in /etc/xdg ${XDG_DATA_DIRS:-/usr/local/share:/usr/share} /usr/share; do
        [[ -n $dir ]] && dirs+=("$dir")
    done
    unset IFS

    for tag in "${tags[@]}"; do
        for dir in "${dirs[@]}"; do
            candidate="$dir/xdg-desktop-portal/${tag}-portals.conf"
            [[ -r $candidate ]] && { printf '%s\n' "$candidate"; return 0; }
        done
    done
    for dir in "${dirs[@]}"; do
        candidate="$dir/xdg-desktop-portal/portals.conf"
        [[ -r $candidate ]] && { printf '%s\n' "$candidate"; return 0; }
    done
    return 1
}

find_system_dbus_service() {
    local name=$1 dir candidate
    local IFS=':'
    for dir in ${XDG_DATA_DIRS:-/usr/local/share:/usr/share} /usr/share; do
        candidate="$dir/dbus-1/services/$name.service"
        [[ -r $candidate ]] && { printf '%s\n' "$candidate"; return 0; }
    done
    return 1
}

# Portal backends and D-Bus helpers they activate during startup are GTK
# programs: forced through the portal they would call the service that is
# waiting for them, deadlocking xdg-desktop-portal for the full 25 s D-Bus
# timeout at login.
DROPINS=(
    "$CONFIG/systemd/user/xdg-desktop-portal-gnome.service.d/50-hsx2.conf"
    "$CONFIG/systemd/user/xdg-desktop-portal-gtk.service.d/50-hsx2.conf"
)
# System D-Bus services activated without a dedicated systemd unit inherit the
# user manager's environment; wrap them in $DATA/dbus-1/services/ so they never
# recurse into xdg-desktop-portal during session startup.
DBUS_EXEMPTS=(
    org.gnome.Settings.GlobalShortcutsProvider
    org.gnome.Shell.PortalHelper
    org.gnome.Shell.Screencast
)

build_portal_conf() {
    local sys_conf base
    if sys_conf=$(find_system_conf); then
        # Drop any pre-existing FileChooser line so hsx2 is the single active entry.
        base=$(grep -vE '^[[:space:]]*org\.freedesktop\.impl\.portal\.FileChooser[[:space:]]*=' "$sys_conf" || true)
    else
        base=$'[preferred]\ndefault=gnome;gtk;\norg.freedesktop.impl.portal.Secret=gnome-keyring;'
    fi
    if ! printf '%s\n' "$base" | grep -qE '^[[:space:]]*\[preferred\][[:space:]]*$'; then
        base=$'[preferred]\ndefault=gnome;gtk;\n'"$base"
    fi
    printf '%s\n%s\norg.freedesktop.impl.portal.FileChooser=hsx2;\n' "$MARK" "$base"
}

install_files() {
    if [[ -e $CONF ]] && ! grep -qxF "$MARK" "$CONF"; then
        echo "refusing to overwrite your own $CONF" >&2
        exit 1
    fi
    mkdir -p "${PORTAL%/*}" "${CONF%/*}" "${SERVICE%/*}" "${DESKTOP%/*}"
    printf '[portal]\nDBusName=%s\nInterfaces=org.freedesktop.impl.portal.FileChooser;\n' \
        "$NAME" > "$PORTAL"
    printf '[D-BUS Service]\nName=%s\nExec=%s GDK_DEBUG=no-portals GTK_USE_PORTAL=0 ADW_DISABLE_PORTAL=1 MALLOC_ARENA_MAX=2 "%s" -m "%s"\n' \
        "$NAME" "$ENV_BIN" "$GJS_BIN" "$HERE/picker.js" > "$SERVICE"
    printf '[Desktop Entry]\n%s\nType=Application\nName=File Picker\nIcon=folder-open-symbolic\nExec="%s" -m "%s"\nStartupWMClass=%s\nNoDisplay=true\n' \
        "$MARK" "$GJS_BIN" "$HERE/picker.js" "$NAME" > "$DESKTOP"
    if command -v update-desktop-database >/dev/null 2>&1; then
        update-desktop-database "$DATA/applications" >/dev/null 2>&1 || true
    fi
    # A user file replaces the system one, so start from the system one.
    # Written only when it differs: its time tells when the routing changed.
    local conf
    conf=$(build_portal_conf)
    [[ -e $CONF && $(<"$CONF") == "$conf" ]] || printf '%s\n' "$conf" > "$CONF"
}

# A picker that cannot start would leave apps without any file dialog.
check_picker() {
    if [[ ! -x $GJS_BIN ]]; then
        echo 'gjs is not installed on this system' >&2
        exit 1
    fi
    env GDK_DEBUG=no-portals GTK_USE_PORTAL=0 ADW_DISABLE_PORTAL=1 \
        "$GJS_BIN" -m "$HERE/picker.js" --check >/dev/null || {
        echo 'the picker cannot start on this system (requires GTK 4 and libadwaita)' >&2
        exit 1
    }
}

remove_conf() {
    local f
    for f in "$CONF" "$CONFIG/xdg-desktop-portal"/*-portals.conf; do
        if [[ -e $f ]] && grep -qxF "$MARK" "$f"; then
            rm -f "$f"
        fi
    done
}

# Has the running portal service read the routing as it is now?
applied() {
    local pid age changed
    command -v systemctl >/dev/null 2>&1 || return 0
    pid=$(systemctl --user show -p MainPID --value xdg-desktop-portal.service 2>/dev/null) || return 0
    [[ ${pid:-0} -gt 0 ]] || return 0   # not running: reads it when it starts
    age=$(ps -o etimes= -p "$pid" 2>/dev/null) || return 0
    # a removed file leaves its time on the directory
    changed=$(stat -c %Y "$CONF" 2>/dev/null || stat -c %Y "${CONF%/*}" 2>/dev/null) || return 0
    (( $(date +%s) - age >= changed ))
}

status() {
    if ! { [[ -e $CONF ]] && grep -qxF "$MARK" "$CONF"; }; then
        echo disabled
    elif [[ -e $PORTAL && -e $DESKTOP ]] && grep -qF "\"$HERE/picker.js\"" "$SERVICE" 2>/dev/null; then
        echo enabled
    else
        echo broken
    fi
    if [[ -e $GTK_ENV ]]; then echo force-gtk on; else echo force-gtk off; fi
    if applied; then echo active; else echo next-login; fi
}

force_gtk_on() {
    local dropin name sys_svc usr_svc exec_line
    for dropin in "${DROPINS[@]}"; do
        mkdir -p "${dropin%/*}"
        printf '%s\n[Service]\nUnsetEnvironment=GDK_DEBUG GTK_USE_PORTAL\n' "$MARK" > "$dropin"
    done
    mkdir -p "$DATA/dbus-1/services"
    for name in "${DBUS_EXEMPTS[@]}"; do
        sys_svc=$(find_system_dbus_service "$name") || continue
        usr_svc="$DATA/dbus-1/services/$name.service"
        if [[ -e $usr_svc ]] && ! grep -qxF "$MARK" "$usr_svc"; then
            continue
        fi
        exec_line=$(sed -n '/^Exec=/{s/^Exec=//p;q;}' "$sys_svc")
        [[ -n $exec_line ]] || continue
        printf '%s\n[D-BUS Service]\nName=%s\nExec=%s GDK_DEBUG=no-portals GTK_USE_PORTAL=0 ADW_DISABLE_PORTAL=1 %s\n' \
            "$MARK" "$name" "$ENV_BIN" "$exec_line" > "$usr_svc"
    done
    mkdir -p "${GTK_ENV%/*}"
    # GTK 3 reads GTK_USE_PORTAL; GTK 4 ignores it and reads GDK_DEBUG.
    printf '%s\nGTK_USE_PORTAL=1\nGDK_DEBUG=portals\n' "$MARK" > "$GTK_ENV"
}

force_gtk_off() {
    local dropin name usr_svc
    rm -f "$GTK_ENV"
    for dropin in "${DROPINS[@]}"; do
        rm -f "$dropin"
        rmdir "${dropin%/*}" 2>/dev/null || true
    done
    for name in "${DBUS_EXEMPTS[@]}"; do
        usr_svc="$DATA/dbus-1/services/$name.service"
        if [[ -e $usr_svc ]] && grep -qxF "$MARK" "$usr_svc"; then
            rm -f "$usr_svc"
        fi
    done
}

stop_backend() {
    local pid=""
    if command -v busctl >/dev/null 2>&1; then
        pid=$(busctl --user call org.freedesktop.DBus /org/freedesktop/DBus \
            org.freedesktop.DBus GetConnectionUnixProcessID s "$NAME" 2>/dev/null || true)
        pid=${pid#u }
    elif command -v gdbus >/dev/null 2>&1; then
        pid=$(gdbus call --session --dest org.freedesktop.DBus --object-path /org/freedesktop/DBus \
            --method org.freedesktop.DBus.GetConnectionUnixProcessID "$NAME" 2>/dev/null \
            | sed -n 's/.*uint32 \([0-9][0-9]*\).*/\1/p' || true)
    fi
    [[ $pid =~ ^[0-9]+$ ]] && kill "$pid" 2>/dev/null || true
}

reload() {
    reload_bus || true
    stop_backend
    if command -v systemctl >/dev/null 2>&1; then
        systemctl --user restart xdg-desktop-portal.service
    fi
}

reload_bus() {
    if command -v busctl >/dev/null 2>&1; then
        busctl --user call org.freedesktop.DBus /org/freedesktop/DBus \
            org.freedesktop.DBus ReloadConfig >/dev/null
    elif command -v gdbus >/dev/null 2>&1; then
        gdbus call --session --dest org.freedesktop.DBus --object-path /org/freedesktop/DBus \
            --method org.freedesktop.DBus.ReloadConfig >/dev/null
    fi
}

systemd_reload() {
    if command -v systemctl >/dev/null 2>&1; then
        systemctl --user daemon-reload 2>/dev/null || true
    fi
}

case ${1:-} in
    install-files) install_files ;;
    enable)
        check_picker
        install_files
        if [[ ${2:-} == --later ]]; then reload_bus || true; else reload; fi
        echo enabled
        ;;
    disable)
        force_gtk_off
        systemd_reload
        remove_conf
        # Until the next login the running portal still asks for this picker:
        # it must stay able to start.
        if [[ ${2:-} != --later ]]; then
            rm -f "$PORTAL" "$SERVICE" "$DESKTOP"
            reload
        else
            rm -f "$DESKTOP"
            reload_bus 2>/dev/null || true
        fi
        echo disabled
        ;;
    force-gtk)
        case ${2:-} in
            on) force_gtk_on ;;
            off) force_gtk_off ;;
            *) echo "usage: $0 force-gtk on|off" >&2; exit 2 ;;
        esac
        systemd_reload
        reload_bus 2>/dev/null || true
        echo "force-gtk $2: log out and back in"
        ;;
    status) status ;;
    log) cat "$STATE/hsx2-picker/requests.log" 2>/dev/null || echo 'no requests yet' ;;
    *) echo "usage: $0 enable|disable [--later]|status|log|install-files|force-gtk on|off" >&2; exit 2 ;;
esac
