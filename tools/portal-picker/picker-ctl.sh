#!/usr/bin/env bash
# Route this user's portal file dialogs to the prototype picker, and back.
#   picker-ctl.sh enable | disable | status | log | install-files
#   picker-ctl.sh force-gtk on|off    (GTK apps too; needs a new login)
set -euo pipefail

HERE=$(cd "$(dirname "$(readlink -f "$0")")" && pwd)
NAME=org.freedesktop.impl.portal.desktop.hsx2
DATA=${XDG_DATA_HOME:-$HOME/.local/share}
CONFIG=${XDG_CONFIG_HOME:-$HOME/.config}
STATE=${XDG_STATE_HOME:-$HOME/.local/state}
PORTAL=$DATA/xdg-desktop-portal/portals/hsx2.portal
CONF=$CONFIG/xdg-desktop-portal/gnome-portals.conf
SERVICE=$DATA/dbus-1/services/$NAME.service
MARK='# written by hsx2 picker-ctl.sh'
SYSTEM_CONF=/usr/share/xdg-desktop-portal/gnome-portals.conf
GTK_ENV=$CONFIG/environment.d/50-hsx2-portal.conf
# Portal backends are GTK programs: forced through the portal they would call
# the service that is waiting for them.
DROPINS=(
    "$CONFIG/systemd/user/xdg-desktop-portal-gnome.service.d/50-hsx2.conf"
    "$CONFIG/systemd/user/xdg-desktop-portal-gtk.service.d/50-hsx2.conf"
)

install_files() {
    if [[ -e $CONF ]] && ! grep -qxF "$MARK" "$CONF"; then
        echo "refusing to overwrite your own $CONF" >&2
        exit 1
    fi
    mkdir -p "${PORTAL%/*}" "${CONF%/*}" "${SERVICE%/*}"
    printf '[portal]\nDBusName=%s\nInterfaces=org.freedesktop.impl.portal.FileChooser;\n' \
        "$NAME" > "$PORTAL"
    # A user file replaces the system one, so start from the system one.
    {
        echo "$MARK"
        cat "$SYSTEM_CONF"
        echo 'org.freedesktop.impl.portal.FileChooser=hsx2;'
    } > "$CONF"
    printf '[D-BUS Service]\nName=%s\nExec=/usr/bin/env GDK_DEBUG=no-portals GTK_USE_PORTAL=0 /usr/bin/gjs -m "%s"\n' \
        "$NAME" "$HERE/picker.js" > "$SERVICE"
}

force_gtk_on() {
    local dropin
    for dropin in "${DROPINS[@]}"; do
        mkdir -p "${dropin%/*}"
        printf '%s\n[Service]\nUnsetEnvironment=GDK_DEBUG GTK_USE_PORTAL\n' "$MARK" > "$dropin"
    done
    mkdir -p "${GTK_ENV%/*}"
    # GTK 3 reads GTK_USE_PORTAL; GTK 4 ignores it and reads GDK_DEBUG.
    printf '%s\nGTK_USE_PORTAL=1\nGDK_DEBUG=portals\n' "$MARK" > "$GTK_ENV"
}

force_gtk_off() {
    local dropin
    rm -f "$GTK_ENV"
    for dropin in "${DROPINS[@]}"; do
        rm -f "$dropin"
        rmdir "${dropin%/*}" 2>/dev/null || true
    done
}

stop_backend() {
    local pid
    pid=$(busctl --user call org.freedesktop.DBus /org/freedesktop/DBus \
        org.freedesktop.DBus GetConnectionUnixProcessID s "$NAME" 2>/dev/null) || return 0
    kill "${pid#u }"
}

reload() {
    busctl --user call org.freedesktop.DBus /org/freedesktop/DBus \
        org.freedesktop.DBus ReloadConfig >/dev/null
    stop_backend
    systemctl --user restart xdg-desktop-portal.service
}

case ${1:-} in
    install-files) install_files ;;
    enable) install_files; reload; echo enabled ;;
    disable)
        rm -f "$PORTAL" "$SERVICE"
        force_gtk_off
        systemctl --user daemon-reload
        if [[ -e $CONF ]] && grep -qxF "$MARK" "$CONF"; then rm -f "$CONF"; fi
        reload
        echo disabled
        ;;
    force-gtk)
        case ${2:-} in
            on) force_gtk_on ;;
            off) force_gtk_off ;;
            *) echo "usage: $0 force-gtk on|off" >&2; exit 2 ;;
        esac
        systemctl --user daemon-reload
        echo "force-gtk $2: log out and back in"
        ;;
    status)
        if [[ -e $PORTAL && -e $CONF && -e $SERVICE ]]; then echo enabled; else echo disabled; fi
        if [[ -e $GTK_ENV ]]; then echo force-gtk on; else echo force-gtk off; fi
        ;;
    log) cat "$STATE/hsx2-picker/requests.log" 2>/dev/null || echo 'no requests yet' ;;
    *) echo "usage: $0 enable|disable|status|log|install-files|force-gtk on|off" >&2; exit 2 ;;
esac
